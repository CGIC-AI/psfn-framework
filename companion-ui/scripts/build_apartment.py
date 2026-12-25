"""Builds the apartment behind the figure: its shapes, its surfaces and its baked light.

    blender --background --factory-startup --python scripts/build_apartment.py -- [--quick] [--no-light] [--out FOLDER]

Everything comes out of this file; nothing is read from disk and every random number has a fixed seed.
Metres, y up, as in three.js: she stands at the origin and looks along +z, the usual camera is in front of her.

It writes
  apartment.glb       shapes, with quantised attributes and without normals, because nothing is lit at run time
  surface.webp        what things are made of: oak, cloth, rug, prints
  light-<part>.webp   light alone, one picture for each part, without the colour of the surface it falls on

The order below: settings, surfaces, shapes, the room itself, the light sheet, baking, files.
"""
import argparse
import ctypes
import json
import math
import struct
import sys
import time
import zlib
from contextlib import contextmanager
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

# ---------------------------------------------------------------------------------------------- settings

LEFT, RIGHT, BACK, FRONT, HIGH = -3.75, 3.75, -2.6, 5.4, 2.8
#: The top of the rug is y = 0, where she stands. The boards lie lower by the thickness of the rug.
BOARDS = -0.012
#: Windows: from, to along the wall, then bottom and top.
BACK_WINDOW = (-3.05, -0.5, 0.46, 2.46)
LEFT_WINDOW = (0.4, 4.3, 0.03, 2.46)
REVEAL = 0.2

LIGHT_SIZE = 1024
SURFACE_WIDTH, SURFACE_HEIGHT = 1024, 1328
#: Empty texels around every chart, so that neighbours do not bleed into each other.
PADDING = 2

arguments = argparse.ArgumentParser()
arguments.add_argument('--quick', action='store_true', help='small, noisy light for a first look')
arguments.add_argument('--no-light', action='store_true', help='shapes and surfaces only; the light on disk still fits if no shape has moved')
arguments.add_argument('--samples', type=int, default=2048, help='rays for a texel')
arguments.add_argument('--parts', default='', help='bakes only these parts, as in sky,lamp; several runs can then share the work')
arguments.add_argument('--out', type=Path, default=Path(__file__).resolve().parents[1] / 'src/lib/embodiment/room')
arguments.add_argument('--keep', type=Path, help='also keeps the light as plain numbers in this folder, to try other encodings')
arguments.add_argument('--blend', type=Path, help='also saves the scene, to look at it in Blender')
OPTIONS = arguments.parse_args(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else [])


def dice(name):
    """Random numbers that belong to one thing, so that changing one thing leaves the others alone."""
    return np.random.default_rng(zlib.crc32(name.encode()))


def linear(color):
    """'#rrggbb' as linear light."""
    value = np.array([int(color[i:i + 2], 16) for i in (1, 3, 5)]) / 255
    return np.where(value <= 0.04045, value / 12.92, ((value + 0.055) / 1.055) ** 2.4)


def encoded(light):
    light = np.clip(light, 0, 1)
    return np.where(light <= 0.0031308, light * 12.92, 1.055 * light ** (1 / 2.4) - 0.055)


# ---------------------------------------------------------------------------------------------- surfaces


def field(random, height, width, down, across):
    """Soft noise that repeats at its edges; `down` and `across` are the sizes of its spots in texels."""
    wave = np.exp(-2 * (math.pi * np.fft.fftfreq(height)[:, None] * down) ** 2 - 2 * (math.pi * np.fft.rfftfreq(width)[None] * across) ** 2)
    noise = np.fft.irfft2(np.fft.rfft2(random.standard_normal((height, width))) * wave, (height, width))
    return (noise - noise.mean()) / noise.std()


class Paint:
    """A patch of the surface sheet. `metres` is its real size; its average colour lets things ask for the colour they want."""

    def __init__(self, x, y, width, height, metres=None):
        self.x, self.y, self.width, self.height = x, y, width, height
        self.metres = metres
        self.mean = np.ones(3)

    def fill(self, sheet, color):
        sheet[self.y:self.y + self.height, self.x:self.x + self.width] = color
        self.mean = color.reshape(-1, 3).mean(0)

    def place(self, u, v, turned=False, random=None):
        """Where a flat pattern of metres lies on this patch. Without a real size the pattern is stretched over all of it."""
        if turned:
            u, v = v, u
        spans = [max(np.ptp(axis), 1e-6) for axis in (u, v)]
        shares = []
        for axis, span, real in zip((u, v), spans, self.metres or spans):
            used = min(1, span / real)
            start = (random.random() if random is not None else 0.5) * (1 - used)
            shares.append(start + (axis - axis.min()) / span * used)
        return self.at(*shares)

    def at(self, across, down):
        """Shares of the patch as places on the sheet, half a texel inside, or the neighbouring patch shows at the edges."""
        return np.stack([
            (self.x + 0.5 + across * (self.width - 1)) / SURFACE_WIDTH,
            (self.y + 0.5 + down * (self.height - 1)) / SURFACE_HEIGHT,
        ], -1)


BOARD_LENGTH, BOARD_WIDTH, BOARD_KINDS = 2.2, 0.15, 6
OAK_BOARDS = [Paint(0, 80 * i, 1024, 76, (BOARD_LENGTH, BOARD_WIDTH)) for i in range(BOARD_KINDS)]
OAK = Paint(0, 484, 512, 152, (1.15, 0.42))
CLOTH = Paint(0, 644, 372, 372, (0.95, 0.95))
RUG = Paint(520, 484, 500, 500)
LINEN = Paint(380, 644, 132, 132, (0.4, 0.4))
KNIT = Paint(380, 784, 132, 112, (0.36, 0.3))
WEAVE = Paint(380, 904, 132, 80, (0.33, 0.2))
LEAF = Paint(380, 992, 132, 28)
PRINT_CAT = Paint(0, 1022, 220, 300)
PRINT_ARCH = Paint(228, 1022, 150, 200)
PRINT_TWIG = Paint(386, 1030, 200, 290)
PLAIN = Paint(1008, 1000, 16, 24)


def oak(random, height, width, contrast=1.0):
    """Pale oiled oak, its grain along the width: wide soft rings, long fibres and a few short pores."""
    y = np.mgrid[0:height, 0:width][0].astype(float)
    bow = field(random, height, width, height / 2.2, width / 2.4) * 1.5 + field(random, height, width, 7, 150) * 0.28
    rings = 0.5 + 0.5 * np.sin((y / 8.5 + bow) * math.pi + random.uniform(0, 6))
    fibres = field(random, height, width, 0.7, 70) + field(random, height, width, 2.2, 190)
    pores = np.clip(field(random, height, width, 0.5, 8) - 1.5, 0, None)
    shade = np.clip(0.34 + contrast * (0.2 * (rings ** 1.6 - 0.4) + 0.06 * fibres) + 0.2 * pores, 0, 1.2)[..., None]
    light, dark = linear('#eddfca'), linear('#cfb693')
    return light + (dark - light) * shade


def paint_surfaces():
    """Draws the surface sheet and returns it as linear colour, first row at the top."""
    sheet = np.full((SURFACE_HEIGHT, SURFACE_WIDTH, 3), -1.0)
    for index, board in enumerate(OAK_BOARDS):
        wood = oak(dice(f'board {index}'), board.height, board.width)
        # The narrow gap between boards, and the one at their end.
        gap = np.ones((board.height, board.width))
        gap[0], gap[-1], gap[:, 0], gap[:, 1] = 0.62, 0.62, 0.6, 0.82
        gap[1], gap[-2] = 0.9, 0.9
        board.fill(sheet, wood * gap[..., None])
    OAK.fill(sheet, oak(dice('veneer'), OAK.height, OAK.width, 0.8))

    random = dice('cloth')
    loops = field(random, CLOTH.height, CLOTH.width, 0.7, 0.7)
    CLOTH.fill(sheet, np.repeat((0.9 + 0.045 * np.tanh(loops) + 0.007 * field(random, CLOTH.height, CLOTH.width, 3, 3))[..., None], 3, 2))

    random = dice('linen')
    threads = field(random, LINEN.height, LINEN.width, 0.5, 40) + field(random, LINEN.height, LINEN.width, 40, 0.5)
    LINEN.fill(sheet, np.repeat((0.94 + 0.011 * threads)[..., None], 3, 2))

    y, x = np.mgrid[0:KNIT.height, 0:KNIT.width].astype(float)
    # Stitches are small v shapes in columns.
    column, row = x / 11, y / 9
    arm = np.abs((column % 1) - 0.5) * 2
    stitch = np.sin((row - arm * 0.8) * 2 * math.pi) * 0.5 + 0.5
    KNIT.fill(sheet, np.repeat((0.74 + 0.2 * stitch * (0.55 + 0.45 * np.sin(arm * math.pi)))[..., None], 3, 2))

    y, x = np.mgrid[0:WEAVE.height, 0:WEAVE.width].astype(float)
    strand = np.where((np.floor(x / 12) + np.floor(y / 8)) % 2 == 0, np.sin((x % 12) / 12 * math.pi), np.sin((y % 8) / 8 * math.pi))
    WEAVE.fill(sheet, np.repeat((0.58 + 0.36 * strand ** 0.7)[..., None], 3, 2))

    # One leaf along the width: a pale midrib and fine veins that leave it at an angle.
    y, x = np.mgrid[0:LEAF.height, 0:LEAF.width].astype(float)
    side = np.abs(y - (LEAF.height - 1) / 2) / (LEAF.height / 2)
    veins = 0.5 + 0.5 * np.cos((x / 9 - side * 1.1) * 2 * math.pi)
    LEAF.fill(sheet, np.repeat((0.78 + 0.2 * np.exp(-(side / 0.09) ** 2) + 0.07 * veins ** 6 * (1 - side) - 0.06 * side)[..., None], 3, 2))

    paint_rug(sheet)
    paint_prints(sheet)
    PLAIN.fill(sheet, np.ones((PLAIN.height, PLAIN.width, 3)))
    # Every patch goes on into the empty space around it, because from far away a texel mixes in what lies next to it.
    for _ in range(4):
        for step, axis in ((1, 0), (-1, 0), (1, 1), (-1, 1)):
            empty = sheet[..., 0] < 0
            sheet[empty] = np.roll(sheet, step, axis)[empty]
    return np.where(sheet < 0, 0.9, sheet)


def paint_rug(sheet):
    """A quarter of the round rug: wool in flat rings, with two quiet stripes near its edge."""
    random = dice('rug')
    y, x = np.mgrid[0:RUG.height, 0:RUG.width] / (RUG.width - 1)
    far = np.hypot(x, y)
    ring = far * 44
    relief = 0.5 - 0.5 * np.cos(ring * 2 * math.pi)
    wool = 0.83 + 0.05 * relief ** 0.6 + 0.014 * field(random, RUG.height, RUG.width, 0.8, 0.8)
    color = wool[..., None] * linear('#f6f2ea') / 0.88
    for at, half in ((0.84, 0.014), (0.895, 0.007)):
        stripe = np.clip((half - np.abs(far - at)) * 90, 0, 1)[..., None]
        color = color * (1 - stripe) + color * linear('#e3d2ba') / linear('#f6f2ea') * stripe
    RUG.fill(sheet, color)


def paint_prints(sheet):
    """Three quiet prints: a white cat in front of the sun, a few arches, a twig."""

    def canvas(print_, paper):
        y, x = np.mgrid[0:print_.height, 0:print_.width]
        # Across the width from 0 to 1, down with the same measure.
        return (x + 0.5) / print_.width, (y + 0.5) / print_.width, np.ones((print_.height, print_.width, 3)) * linear(paper)

    def lay(color, inside, tone, width):
        """Paints where `inside` is above zero; it is measured in widths of the print."""
        share = np.clip(inside * width + 0.5, 0, 1)[..., None]
        return color * (1 - share) + (linear(tone) if isinstance(tone, str) else tone) * share

    ellipse = lambda x, y, cx, cy, rx, ry: (1 - np.hypot((x - cx) / rx, (y - cy) / ry)) * min(rx, ry)

    x, y, color = canvas(PRINT_CAT, '#f8f3ea')
    wide = PRINT_CAT.width
    glow = np.clip((y - 0.2) / 0.7, 0, 1)[..., None]
    color = lay(color, ellipse(x, y, 0.5, 0.55, 0.335, 0.335), linear('#efbf9c') * (1 - glow) + linear('#e39c80') * glow, wide)
    color = lay(color, np.minimum(ellipse(x, y, 0.42, 1.62, 0.95, 0.66), y - 0.2), '#c3cbb2', wide)
    color = lay(color, np.minimum(ellipse(x, y, 0.95, 1.66, 0.8, 0.58), y - 0.2), '#aab59a', wide)
    # An ear is a small triangle: below its two slanted sides and above the head.
    ears = np.maximum.reduce([np.minimum(0.66 - y, (y - 0.515) * 0.5 - np.abs(x - 0.5 - side * (0.068 - (y - 0.515) * 0.18))) for side in (-1, 1)])
    cat = np.maximum.reduce([
        ellipse(x, y, 0.5, 0.645, 0.093, 0.08), ellipse(x, y, 0.5, 0.86, 0.125, 0.185), ears,
        # The tail lies around her side.
        0.021 - np.abs(np.hypot((x - 0.585) / 1.15, y - 0.93) - 0.105) - np.clip(0.93 - y, 0, 1) * 0.5 - np.clip(0.55 - x, 0, 1),
    ])
    color = lay(color, cat, '#fdfaf4', wide)
    PRINT_CAT.fill(sheet, color)

    x, y, color = canvas(PRINT_ARCH, '#f6f0e6')
    for outer, tone in ((0.36, '#dcae98'), (0.27, '#e8cda8'), (0.18, '#b3bda0'), (0.09, '#cf9076')):
        arch = np.where(y < 0.68, outer - np.hypot(x - 0.5, y - 0.68), np.minimum(outer - np.abs(x - 0.5), 1.02 - y))
        color = lay(color, arch, tone, PRINT_ARCH.width)
        gap = np.where(y < 0.68, outer - 0.065 - np.hypot(x - 0.5, y - 0.68), np.minimum(outer - 0.065 - np.abs(x - 0.5), 1.02 - y))
        color = lay(color, gap, '#f6f0e6', PRINT_ARCH.width)
    PRINT_ARCH.fill(sheet, color)

    x, y, color = canvas(PRINT_TWIG, '#f4efe5')
    color = lay(color, 0.004 - np.abs(x - 0.5 - 0.05 * np.sin(y * 2.4)) - np.clip(0.22 - y, 0, 1) - np.clip(y - 1.25, 0, 1), '#7d8b6c', PRINT_TWIG.width)
    for index in range(9):
        side, cy = (-1) ** index, 0.3 + index * 0.095
        cx = 0.5 + 0.05 * math.sin(cy * 2.4) + side * 0.12
        angle = side * -0.75
        u, v = (x - cx) * math.cos(angle) - (y - cy) * math.sin(angle), (x - cx) * math.sin(angle) + (y - cy) * math.cos(angle)
        color = lay(color, ellipse(u, v, 0, 0, 0.115, 0.043), '#9aa888' if index % 3 else '#c9b79b', PRINT_TWIG.width)
    PRINT_TWIG.fill(sheet, color)


# ---------------------------------------------------------------------------------------------- shapes


class Piece:
    """One surface in one sheet, with its flat pattern for the light."""

    def __init__(self, points, faces, chart, surface, tint, detail, stuff, body):
        self.points, self.faces, self.chart, self.surface = points, faces, chart, surface
        self.tint, self.detail, self.stuff, self.body = tint, detail, stuff, body
        self.light = self.bake = None


class Look:
    """What a shape is made of."""

    def __init__(self, paint=None, color='#ffffff', stuff='solid', glow=0.0, turned=False, spread=0.0):
        self.paint, self.color, self.stuff, self.glow = paint or PLAIN, color, stuff, glow
        self.turned, self.spread = turned, spread

    def tint(self, random):
        """The factor on the surface sheet that gives the wanted colour."""
        shift = 1 + self.spread * random.uniform(-1, 1) if self.spread else 1
        wanted = linear(self.color) * shift
        return np.clip(wanted / self.paint.mean, 0, 1)


class Room:
    """Collects pieces by group. A group is what fades together; `wall` names the wall it hangs on."""

    def __init__(self):
        self.groups = {}
        self.walls = {}
        self.current = None
        self.bodies = 0
        self.detail = 1.0
        self.random = dice('room')

    @contextmanager
    def group(self, name, wall=None, detail=1.0):
        self.groups.setdefault(name, [])
        self.walls[name] = wall
        self.current, self.detail, self.random = name, detail, dice(name)
        yield
        self.current = None

    def every(self):
        return [piece for group in self.groups.values() for piece in group]

    def body(self):
        self.bodies += 1
        return self.bodies

    def add(self, points, faces, chart, look, detail=1.0, surface=None, body=None, tint=None, glow=None):
        points = np.asarray(points, float).reshape(-1, 3)
        chart = np.asarray(chart, float).reshape(-1, 2)
        if surface is None:
            surface = look.paint.place(chart[:, 0], chart[:, 1], look.turned, self.random)
        if tint is None:
            tint = look.tint(self.random)
        colors = np.empty((len(points), 4))
        colors[:, :3] = tint
        colors[:, 3] = look.glow if glow is None else np.asarray(glow).reshape(-1)
        detail = np.broadcast_to(np.asarray(detail, float) * self.detail, 2)
        faces, surface = np.asarray(faces, int).reshape(-1, 3), surface.reshape(-1, 2)
        self.groups[self.current].append(Piece(points, faces, chart - chart.min(0), surface, colors, detail, look.stuff, body or self.body()))

    def grid(self, points, look, **more):
        """Points in rows and columns; seen from its front, columns go right and rows go up."""
        points = np.asarray(points, float)
        rows, columns = points.shape[:2]
        across = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(points, axis=1), axis=2).mean(0))])
        up = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=2).mean(1))])
        chart = np.stack(np.meshgrid(across, up), -1)
        self.add(points, grid_faces(rows, columns), chart, look, **more)

    # -- simple bodies

    def box(self, size, at, look, r=0.0, steps=1, cuts=(1, 1, 1), sides='+x-x+y-y+z-z', turn=(0, 0, 0), shape=None, detail=1.0, looks=None):
        """A box around `at` with rounded edges. `shape` may bend its points before it is turned and placed."""
        half = np.array(size, float) / 2
        r = min(r, half.min() * 0.999)
        body = self.body()
        for name in [sides[i:i + 2] for i in range(0, len(sides), 2)]:
            axes = SIDES[name]
            u, v = [rim_lines(half[a], r, steps, cuts[a]) for a in axes[0][:2]]
            q = np.zeros((len(v), len(u), 3))
            q[..., axes[0][0]] = np.array(u)[None, :] * axes[1][0]
            q[..., axes[0][1]] = np.array(v)[:, None] * axes[1][1]
            q[..., axes[0][2]] = half[axes[0][2]] * axes[1][2]
            if r:
                inner = np.clip(q, -half + r, half - r)
                out = q - inner
                q = inner + out * (r / np.linalg.norm(out, axis=-1, keepdims=True))
            if shape:
                q = shape(q.reshape(-1, 3)).reshape(q.shape)
            self.grid(placed(q, at, turn), (looks or {}).get(name, look), body=body, detail=detail)

    def moulding(self, profile, start, end, inward, look, detail=1.0):
        """A strip along a wall: `profile` is (distance from the wall, height) from bottom to top, `start` and `end` are (x, z)."""
        rows = [[(x + inward[0] * out, up, z + inward[1] * out) for x, z in (start, end)] for out, up in profile]
        self.grid(np.array(rows), look, detail=detail)

    def lathe(self, profile, at, look, around=24, turn=(0, 0, 0), detail=1.0, glow=None, squash=(1, 1), surface=None):
        """Turns a profile of (radius, height) around the y axis. Going up it is seen from outside, going down from inside."""
        profile = np.array(profile, float)
        # Never quite a point: a triangle without area has no side to be lit from and would bake black.
        profile[:, 0] = np.maximum(profile[:, 0], 0.001)
        angle = np.linspace(-math.pi, math.pi, around + 1)
        points = np.stack([
            profile[:, None, 0] * np.sin(angle) * squash[0],
            np.repeat(profile[:, None, 1], around + 1, 1),
            profile[:, None, 0] * np.cos(angle) * squash[1],
        ], -1)
        if glow is not None:
            glow = np.repeat(np.asarray(glow, float)[:, None], around + 1, 1)
        self.grid(placed(points, at, turn), look, detail=detail, glow=glow, surface=surface)

    def disc(self, radius, at, look, around=24, turn=(0, 0, 0), detail=1.0, facing=1):
        angle = np.linspace(0, 2 * math.pi, around, endpoint=False)
        rim = np.stack([radius * np.cos(angle), np.zeros(around), -radius * np.sin(angle) * facing], -1)
        points = np.concatenate([[[0, 0, 0]], rim])
        faces = [(0, 1 + i, 1 + (i + 1) % around) for i in range(around)]
        self.add(placed(points, at, turn), faces, points[:, [0, 2]] * (1, facing), look, detail=detail)

    def tube(self, path, radius, look, around=6, detail=1.0):
        """A bar along a path; `radius` may differ from point to point."""
        path = np.array(path, float)
        radius = np.broadcast_to(np.asarray(radius, float), len(path))
        along = np.gradient(path, axis=0)
        along /= np.linalg.norm(along, axis=1, keepdims=True)
        side = np.cross(along[0], (0, 0, 1) if abs(along[0][2]) < 0.9 else (1, 0, 0))
        rings = []
        for point, ahead, thick in zip(path, along, radius):
            side = side - ahead * side.dot(ahead)
            side /= np.linalg.norm(side)
            other = np.cross(ahead, side)
            angle = np.linspace(0, 2 * math.pi, around + 1)
            rings.append(point + thick * (np.cos(angle)[:, None] * side + np.sin(angle)[:, None] * other))
        self.grid(np.array(rings), look, detail=detail)

    # -- soft things

    def pillow(self, width, height, thick, at, look, turn=(0, 0, 0), cuts=9, detail=1.0, back=True):
        """A filled cushion with pulled corners and a few creases; it stands upright and faces +z."""
        s = np.sin(np.linspace(-1, 1, cuts) * math.pi / 2)
        u, v = np.meshgrid(s, s)
        random = self.random
        crease = sum(0.05 * np.cos(random.uniform(2, 5) * u + random.uniform(2, 5) * v + random.uniform(0, 6)) for _ in range(3))
        belly = ((1 - u ** 2) * (1 - v ** 2)) ** 0.42 * (1 + crease)
        x = width / 2 * u * (1 - 0.07 * (1 - v ** 2) * u ** 2)
        y = height / 2 * v * (1 - 0.07 * (1 - u ** 2) * v ** 2)
        body = self.body()
        front = np.stack([x, y, thick / 2 * belly], -1)
        self.grid(placed(front, at, turn), look, body=body, detail=detail)
        if back:
            rear = np.stack([x, y, -thick / 2 * belly], -1)[:, ::-1]
            self.grid(placed(rear, at, turn), look, body=body, detail=detail * 0.5)

    def leaf(self, base, heading, rise, length, width, look, droop=0.9, fold=0.25, cuts=5, detail=1.0, tip=0.75, twist=0.0):
        """One leaf that starts at `base`, points along `heading` (an angle around y) and rises by `rise` before it bends down."""
        # Close together at the stem, where the outline turns most.
        t = np.linspace(0, 1, cuts + 1) ** 1.3
        angle = rise - droop * t ** 1.4
        step = np.diff(t)[:, None] * length
        ahead = np.stack([np.sin(heading) * np.cos(angle), np.sin(angle), np.cos(heading) * np.cos(angle)], -1)
        spine = np.array(base) + np.concatenate([[np.zeros(3)], np.cumsum((ahead[1:] + ahead[:-1]) / 2 * step, 0)])
        flat = np.array([np.cos(heading), 0, -np.sin(heading)])
        up = np.cross(ahead, flat)
        across = flat * math.cos(twist) + up * math.sin(twist)
        lift = up * math.cos(twist) - flat * math.sin(twist)
        half = width / 2 * np.sin(math.pi * np.clip(t, 0, 1) ** tip) ** 0.8
        half[0], half[-1] = width * 0.03, width * 0.02
        points = np.stack([spine + s * half[:, None] * across + abs(s) * fold * half[:, None] * lift for s in (1, 0, -1)], 1)
        surface = look.paint.place(np.repeat(t[:, None], 3, 1).reshape(-1), np.tile([0.0, 0.5, 1.0], cuts + 1))
        self.grid(points, look, surface=surface, detail=detail)


#: For every side of a box: which axes run right, up and out, and their signs.
SIDES = {
    '+x': ((2, 1, 0), (-1, 1, 1)), '-x': ((2, 1, 0), (1, 1, -1)),
    '+y': ((0, 2, 1), (1, -1, 1)), '-y': ((0, 2, 1), (1, 1, -1)),
    '+z': ((0, 1, 2), (1, 1, 1)), '-z': ((0, 1, 2), (-1, 1, -1)),
}


def rim_lines(half, r, steps, cuts):
    """Where a side is cut along one axis: half of the rounded edge, the flat middle, half of the other edge."""
    rim = [-half + r * (1 - math.tan(math.pi / 4 * i / steps)) for i in range(steps, 0, -1)] if r else []
    flat = list(np.linspace(-half + r, half - r, cuts + 1)) if half - r > 1e-6 else [0.0]
    return rim + flat + [-x for x in reversed(rim)]


def grid_faces(rows, columns):
    corner = (np.arange(rows - 1)[:, None] * columns + np.arange(columns - 1)).reshape(-1)
    a, b, c, d = corner, corner + 1, corner + columns + 1, corner + columns
    return np.stack([a, b, c, a, c, d], -1).reshape(-1, 3)


def cells(xs, ys):
    """A flat pattern cut into rectangles that share no points, so that each can have its own colour: points, faces, middles."""
    corners = np.array([[(x0, y0), (x1, y0), (x1, y1), (x0, y1)] for y0, y1 in zip(ys, ys[1:]) for x0, x1 in zip(xs, xs[1:])])
    first = np.arange(0, corners.size // 2, 4)[:, None]
    return corners.reshape(-1, 2), np.concatenate([first + (0, 1, 2), first + (0, 2, 3)]), corners.mean(1)


def smooth(path, steps):
    """A curve through all points of `path`, in `steps` pieces from each to the next."""
    path = np.asarray(path, float)
    slope, a, b = np.gradient(path, axis=0), path[:-1], path[1:]
    t = np.arange(steps)[:, None, None] / steps
    curve = (1 - t) ** 2 * (a * (1 + 2 * t) + slope[:-1] * t) + t ** 2 * (b * (3 - 2 * t) - slope[1:] * (1 - t))
    return np.concatenate([curve.swapaxes(0, 1).reshape(-1, path.shape[1]), path[-1:]])


def placed(points, at, turn=(0, 0, 0)):
    """Turns points around x, then z, then y (degrees) and moves them to `at`."""
    x, y, z = np.radians(turn)
    rx = np.array([[1, 0, 0], [0, math.cos(x), -math.sin(x)], [0, math.sin(x), math.cos(x)]])
    ry = np.array([[math.cos(y), 0, math.sin(y)], [0, 1, 0], [-math.sin(y), 0, math.cos(y)]])
    rz = np.array([[math.cos(z), -math.sin(z), 0], [math.sin(z), math.cos(z), 0], [0, 0, 1]])
    return np.asarray(points) @ (ry @ rz @ rx).T + np.asarray(at, float)


# ---------------------------------------------------------------------------------------------- the room

WALL, CEILING, TRIM = '#f4f2ee', '#f7f6f3', '#f8f7f4'
SHELL = 'shell'


def build_room():
    room = Room()
    floor(room)
    shell(room)
    window_back(room)
    window_left(room)
    bench(room)
    small_plant(room)
    lamp(room)
    sofa(room)
    ledge(room)
    tall_plant(room)
    shelves(room)
    dining(room)
    kitchen(room)
    return room


#: The floor behind the camera gets fewer texels: from this z on, a metre counts only this much.
FLOOR_KNEE, FLOOR_SPARSE = 1.4, 0.42
#: The boards end where the skirting stands.
FLOOR_EDGE = {'left': LEFT + 0.014, 'back': BACK + 0.014, 'right': RIGHT - 0.014, 'front': FRONT - 0.014}
#: Free floor inside of each wall. From outside the wall is gone, and so must be the shadows of what stood in front of it.
CLEAR = {'left': -2.6, 'back': -1.3, 'right': 1.45, 'front': 2.4}


def floor_spread(z):
    return np.minimum(z, FLOOR_KNEE) + np.maximum(z - FLOOR_KNEE, 0) * FLOOR_SPARSE


def floor_plan(room):
    """How a place on the floor finds its light: a start on the sheet, then the way for a metre of x and of spread z."""
    piece = room.groups['floor'][0]
    places = np.column_stack([np.ones(len(piece.points)), piece.points[:, 0], floor_spread(piece.points[:, 2])])
    way = np.linalg.lstsq(places, piece.light, rcond=None)[0]
    return {'light': way.round(7).tolist(), 'knee': FLOOR_KNEE, 'sparse': FLOOR_SPARSE, 'edge': FLOOR_EDGE, 'clear': CLEAR}


def floor(room):
    """Boards along the view, every one its own piece of oak."""
    random = dice('floor')
    left, right, back, front = (FLOOR_EDGE[side] for side in ('left', 'right', 'back', 'front'))
    with room.group('floor'):
        points, faces, chart, surface, tints = [], [], [], [], []
        for column in range(round((RIGHT - LEFT) / BOARD_WIDTH)):
            x0, x1 = LEFT + column * BOARD_WIDTH, LEFT + (column + 1) * BOARD_WIDTH
            x0, x1 = max(x0, left), min(x1, right)
            z = back - random.uniform(0, 1.6)
            while z < front:
                length = random.uniform(1.25, BOARD_LENGTH - 0.02)
                kind, mirrored = OAK_BOARDS[random.integers(BOARD_KINDS)], random.random() < 0.5
                tone = np.clip(0.93 + 0.055 * random.standard_normal() + np.array([0, -0.004, -0.012]) * random.standard_normal(), 0.8, 1)
                # Cut where the spread of the light changes, or the light would not meet between boards.
                stops = [z, FLOOR_KNEE, z + length] if z < FLOOR_KNEE < z + length else [z, z + length]
                for a, b in zip(stops, stops[1:]):
                    p, q = max(a, back), min(b, front)
                    if q - p < 1e-4:
                        continue
                    first = len(points)
                    for zz, xx in ((q, x0), (q, x1), (p, x1), (p, x0)):
                        points.append((xx, BOARDS, zz))
                        chart.append((xx, -float(floor_spread(zz))))
                        along = (zz - z) / BOARD_LENGTH
                        across = (xx - x0) / (x1 - x0)
                        across = 1 - across if mirrored else across
                        surface.append(kind.at(along, across))
                        tints.append(tone)
                    faces += [(first, first + 1, first + 2), (first, first + 2, first + 3)]
                z += length
        room.add(points, faces, chart, Look(stuff='shell'), surface=np.array(surface), tint=np.array(tints))
        # Boards share no points, so a pixel of nothing could show between two of them. There is wood underneath.
        corners = ((left - 0.1, front + 0.1), (right + 0.1, front + 0.1), (right + 0.1, back - 0.1), (left - 0.1, back - 0.1))
        under = np.array([(x, BOARDS - 0.002, z) for x, z in corners])
        wood, middle = OAK_BOARDS[0], np.tile(OAK_BOARDS[0].at(0.5, 0.5), (4, 1))
        room.add(under, [(0, 1, 2), (0, 2, 3)], under[:, [0, 2]], Look(wood, '#dccaae', stuff='shell'), surface=middle, detail=0.001)


def wall_piece(room, across, up, holes, at, look, detail):
    """A flat wall cut along the lines of its holes. `at` turns wall coordinates into points."""
    xs = sorted({*across, *(x for hole in holes for x in hole[:2])})
    ys = sorted({*up, *(y for hole in holes for y in hole[2:])})
    flat = np.stack(np.meshgrid(xs, ys), -1)
    middle = (flat[:-1, :-1] + flat[1:, 1:]) / 2
    keep = np.ones(middle.shape[:2], bool)
    for x0, x1, y0, y1 in holes:
        keep &= ~((middle[..., 0] > x0) & (middle[..., 0] < x1) & (middle[..., 1] > y0) & (middle[..., 1] < y1))
    faces = grid_faces(len(ys), len(xs)).reshape(-1, 2, 3)[keep.reshape(-1)]
    room.add(at(flat.reshape(-1, 2)), faces, flat, look, detail=detail)


def shell(room):
    wall, trim = Look(color=WALL, stuff='shell'), Look(color=TRIM)
    top = 0.075
    with room.group(SHELL):
        flat = lambda order: lambda p: np.stack(order(p[:, 0], p[:, 1], np.zeros(len(p))), -1)
        wall_piece(room, (LEFT, RIGHT), (top, HIGH), [BACK_WINDOW], flat(lambda a, y, o: (a, y, o + BACK)), wall, 1.0)
        # Seen from inside, right is towards the camera on the left wall and away from it on the right wall.
        z0, z1, y0, y1 = LEFT_WINDOW
        wall_piece(room, (-FRONT, -BACK), (top, HIGH), [(-z1, -z0, top, y1)], flat(lambda a, y, o: (o + LEFT, y, -a)), wall, 0.55)
        wall_piece(room, (BACK, FRONT), (top, HIGH), [], flat(lambda a, y, o: (o + RIGHT, y, a)), wall, 0.5)
        wall_piece(room, (-RIGHT, -LEFT), (top, HIGH), [], flat(lambda a, y, o: (-a, y, o + FRONT)), wall, 0.45)
        wall_piece(room, (LEFT, RIGHT), (BACK, FRONT), [], flat(lambda a, b, o: (a, o + HIGH, b)), Look(color=CEILING, stuff='shell'), 0.3)
        # The skirting; always from left to right as seen from inside. Its upper edge is a slope, because
        # whoever looks in from outside, through a wall that is not there, would see a flat one as a bright line.
        profile = [(0.014, BOARDS), (0.014, top - 0.014), (0, top)]
        for start, end, inward in (
            ((LEFT, BACK), (RIGHT, BACK), (0, 1)), ((RIGHT, BACK), (RIGHT, FRONT), (-1, 0)), ((RIGHT, FRONT), (LEFT, FRONT), (0, -1)),
            ((LEFT, FRONT), (LEFT, z1), (1, 0)), ((LEFT, z0), (LEFT, BACK), (1, 0)),
        ):
            room.moulding(profile, start, end, inward, trim, detail=(0.4, 1))
        rug(room)


def rug(room):
    """Round and flat, its upper side exactly at y = 0."""
    radius, around = 1.15, 64
    look = Look(RUG, '#f3eee5', stuff='shell')
    angle = np.linspace(0, 2 * math.pi, around, endpoint=False)
    rings = [(radius - 0.012, 0.0), (radius - 0.003, -0.003), (radius, BOARDS)]
    points, chart, surface = [(0, 0, 0)], [(0, 0)], [(0, 0)]
    for ring, height in rings:
        spread = ring + (0.004 if height == BOARDS else 0)
        points += list(np.stack([ring * np.cos(angle), np.full(around, height), -ring * np.sin(angle)], -1))
        chart += list(np.stack([spread * np.cos(angle), spread * np.sin(angle)], -1))
        surface += list(np.abs(np.stack([np.cos(angle), np.sin(angle)], -1)) * ring / radius)
    faces = [(0, 1 + i, 1 + (i + 1) % around) for i in range(around)]
    for ring in range(len(rings) - 1):
        a = 1 + ring * around
        for i in range(around):
            j = (i + 1) % around
            faces += [(a + i, a + around + i, a + around + j), (a + i, a + around + j, a + j)]
    surface = np.array(surface)
    place = np.stack([RUG.x + 0.5 + surface[:, 0] * (RUG.width - 1), RUG.y + 0.5 + surface[:, 1] * (RUG.height - 1)], -1) / (SURFACE_WIDTH, SURFACE_HEIGHT)
    room.add(points, faces, chart, look, surface=place)


def window(room, span, at, bars, sill):
    """Reveal, frame and bars of one window. `at` places a box given in wall coordinates: along, up, out."""
    a0, a1, y0, y1 = span
    trim = Look(color=TRIM)
    across, tall, middle = a1 - a0, y1 - y0, (y0 + y1) / 2
    centre = (a0 + a1) / 2
    # The reveal: four sides of the hole, seen from inside it.
    at((across, 0.02, REVEAL), (centre, y1 + 0.01, -REVEAL / 2), trim, 'down')
    at((0.02, tall, REVEAL), (a0 - 0.01, middle, -REVEAL / 2), trim, 'right')
    at((0.02, tall, REVEAL), (a1 + 0.01, middle, -REVEAL / 2), trim, 'left')
    if sill:
        at((across + 0.08, 0.03, REVEAL + 0.045), (centre, y0 - 0.015, -REVEAL / 2 + 0.0225), trim, 'board')
    else:
        # A low threshold; it stands out as far as the skirting does, and its round ends lie under the reveal.
        at((across + 0.016, y0 - BOARDS + 0.02, REVEAL + 0.014), (centre, (y0 + BOARDS) / 2 - 0.01, 0.007 - REVEAL / 2), trim, 'board')
    deep, wide = 0.055, 0.055
    out = -REVEAL + deep / 2 + 0.01
    at((across, wide, deep), (centre, y1 - wide / 2, out), trim, 'bar')
    at((across, wide, deep), (centre, y0 + wide / 2, out), trim, 'bar')
    for a in (a0 + wide / 2, a1 - wide / 2, *bars):
        at((wide if a not in bars else 0.05, tall, deep), (a, middle, out), trim, 'post')


def curtain(room, start, end, along, top, bottom, folds, deep, seed, density=0.62):
    """A sheer panel from `start` to `end`; `along` turns (position, height, depth) into a point."""
    random = dice(seed)
    columns, rows = folds * 8 + 1, 7
    u = np.linspace(0, 1, columns)
    v = np.linspace(0, 1, rows)
    # Every fold has its own width and depth, and they wander a little on their way down.
    phase = u * folds + 0.16 * np.interp(u * folds, np.arange(folds + 1), random.standard_normal(folds + 1))
    strength = np.interp(phase, np.arange(folds + 1), random.uniform(0.65, 1.15, folds + 1))
    drift = np.interp(phase, np.arange(folds + 1), random.uniform(-0.25, 0.25, folds + 1))
    points = np.empty((rows, columns, 3))
    veil = np.empty((rows, columns))
    for row, height in enumerate(v):
        fall = 1 - height
        depth = deep * strength * (0.45 + 0.55 * min(1, fall * 3)) * np.sin(2 * math.pi * (phase + drift * fall * 0.6))
        spread = 1 + 0.035 * fall ** 2
        position = start + (end - start) * (0.5 + (u - 0.5) * spread)
        points[row] = along(position, bottom + (top - bottom) * height, depth)
        # Seen from the side a fold shows more cloth, so it hides more of what is behind.
        slope = np.gradient(depth) / np.maximum(np.abs(np.gradient(position)), 1e-6)
        veil[row] = 1 - (1 - density) ** np.sqrt(1 + slope ** 2)
    room.grid(points, Look(LINEN, '#fbfaf7', stuff='sheer'), glow=np.clip(veil, 0, 0.97), detail=(0.8, 0.55))


def window_back(room):
    z_track = BACK + 0.1

    def at(size, place, look, kind):
        x, y, out = place
        sides = {'down': '-y', 'right': '+x', 'left': '-x', 'board': '+y+z-y', 'bar': '+z+y-y', 'post': '+z+x-x'}[kind]
        r = {'board': 0.008, 'bar': 0.006, 'post': 0.006}.get(kind, 0)
        room.box(size, (x, y, BACK + out), look, r=r, sides=sides, detail=0.8)

    with room.group('window back', 'back'):
        window(room, BACK_WINDOW, at, np.linspace(*BACK_WINDOW[:2], 4)[1:-1], True)
        room.box((3.3, 0.022, 0.03), (-1.85, HIGH - 0.011, z_track), Look(color=TRIM), sides='+z-y', detail=0.5)
        folds = lambda position, height, depth: np.stack([position, np.full(len(position), height), z_track + depth], -1)
        curtain(room, -1.03, -0.33, folds, HIGH - 0.02, BOARDS + 0.012, 9, 0.042, 'curtain right')
        curtain(room, -3.42, -2.86, folds, HIGH - 0.02, BOARDS + 0.012, 7, 0.042, 'curtain left')


def window_left(room):
    x_track = LEFT + 0.1

    def at(size, place, look, kind):
        # Along this wall positions are z; its inside looks towards +x.
        z, y, out = place
        along, tall, deep = size
        sides = {'down': '-y', 'right': '+z', 'left': '-z', 'board': '+y+x-y', 'bar': '+x+y-y', 'post': '+x+z-z'}[kind]
        r = {'board': 0.008, 'bar': 0.006, 'post': 0.006}.get(kind, 0)
        room.box((deep, tall, along), (LEFT + out, y, z), look, r=r, sides=sides, detail=0.6)

    with room.group('window left', 'left', detail=0.8):
        window(room, LEFT_WINDOW, at, np.linspace(*LEFT_WINDOW[:2], 5)[1:-1], False)
        room.box((0.03, 0.022, 4.9), (x_track, HIGH - 0.011, 2.36), Look(color=TRIM), sides='+x-y', detail=0.4)
        # Seen from inside, right is towards -z.
        folds = lambda position, height, depth: np.stack([x_track + depth, np.full(len(position), height), position], -1)
        curtain(room, 0.72, 0.05, folds, HIGH - 0.02, BOARDS + 0.012, 8, 0.042, 'curtain far', 0.6)
        curtain(room, 4.76, 4.12, folds, HIGH - 0.02, BOARDS + 0.012, 8, 0.042, 'curtain near', 0.6)


#: Where the floor lamp and the stool stand: x, z. A shade begins at this height, and its bulb hangs in the middle of it.
LAMP, SHADE = (0.84, -2.22), (1.13, 0.27)
STOOL = (0.48, -2.26)


def lamp(room):
    x, z = LAMP
    with room.group('lamp'):
        metal = Look(color='#e9e2d6')
        room.lathe([(0.13, 0.0), (0.13, 0.012), (0.123, 0.019)], (x, BOARDS, z), metal, around=28)
        room.disc(0.123, (x, BOARDS + 0.019, z), metal, around=28)
        room.tube([(x, 0.0, z), (x, 1.17, z)], 0.0095, Look(OAK, '#d9bd96'), around=8)
        shade_lamp(room, (x, SHADE[0], z), 0.195, 0.155, SHADE[1])


def shade_lamp(room, at, wide, narrow, tall):
    """A cloth shade that is open above and below, with a bulb inside."""
    x, y, z = at
    steps = np.array([0, 0.045, 0.05, 0.24, 0.42, 0.6, 0.78, 0.95, 0.955, 1])
    profile = np.array([(wide + (narrow - wide) * s, tall * s) for s in steps])
    # Brightest near the bulb, a little below the middle. The hems are double cloth and let less light through.
    glow = (0.5 + 0.5 * np.exp(-((steps - 0.42) / 0.33) ** 2)) * np.where(np.abs(steps - 0.5) > 0.453, 0.66, 1)
    room.lathe(profile, at, Look(LINEN, '#f3e8d6', stuff='shade'), around=32, glow=glow, surface=wrapped(LINEN, len(profile), 32, 4))
    room.lathe(profile[::-1] - (0.003, 0), at, Look(color='#fbf4e8'), around=32, glow=np.minimum(1, glow[::-1] * 1.2), detail=0.5)
    bulb = [(0.0, -0.045), (0.03, -0.03), (0.042, 0.0), (0.03, 0.03), (0.0, 0.045)]
    room.lathe(bulb, (x, y + tall * 0.42, z), Look(color='#ffffff', stuff='bulb', glow=1.0), around=10, detail=0.5)


def wrapped(paint, rows, around, laps):
    """Lays a patch around a lathe, `laps` times back and forth, so that its threads keep their size."""
    share, up = np.meshgrid(np.linspace(0, laps, around + 1), np.linspace(0, 0.8, rows))
    return paint.at(1 - np.abs(share % 2 - 1), up)


def sofa(room):
    """Low and round, in a light looped cloth."""
    x0, x1, z0 = 1.2, 3.26, -2.5
    wide, deep = x1 - x0, 0.9
    cx, cz = (x0 + x1) / 2, z0 + deep / 2
    cloth = Look(CLOTH, '#ebe5db')
    with room.group('sofa'):
        for sx in (-1, 1):
            for sz in (-1, 1):
                foot = (cx + sx * (wide / 2 - 0.1), BOARDS, cz + sz * (deep / 2 - 0.1))
                room.lathe([(0.014, 0.0), (0.02, 0.13)], foot, Look(OAK, '#cfae84'), around=10, detail=0.6)
        # The arms go down to the feet and the base ends inside of them: where two sides nearly meet, a thin black line would show.
        room.box((wide - 0.2, 0.16, deep - 0.07), (cx, 0.2, cz), cloth, r=0.02, sides='+z-y+y', detail=0.8)
        room.box((wide - 0.1, 0.5, 0.2), (cx, 0.46, z0 + 0.12), cloth, r=0.09, steps=2, cuts=(2, 1, 1), sides='+z+y+x-x', detail=0.8)
        for side in (-1, 1):
            room.box((0.2, 0.46, deep), (cx + side * (wide / 2 - 0.1), 0.335, cz), cloth, r=0.085, steps=3, cuts=(1, 1, 2))
        seat = (wide - 0.4) / 2

        def puff(crown, rear):
            def bend(p):
                q = p.copy()
                q[:, 1] += np.where(p[:, 1] > 0, crown, 0) * (1 - (p[:, 0] / (seat / 2)) ** 2) * (1 - (p[:, 2] / 0.36) ** 2)
                q[:, 2] += np.where(p[:, 2] > 0, rear, 0) * (1 - (p[:, 0] / (seat / 2)) ** 2) * np.clip(1 - (p[:, 1] / 0.2) ** 2, 0, 1)
                return q
            return bend

        for side in (-1, 1):
            x = cx + side * seat / 2
            # The seat hangs over the edge of the base. If two round edges met there, the groove between them would be a dark stroke.
            room.box((seat - 0.006, 0.19, 0.72), (x, 0.34, cz + 0.085), cloth, r=0.06, steps=2, cuts=(4, 1, 4), sides='+y+z+x-x',
                     shape=puff(0.022, 0.012))
            room.box((seat - 0.012, 0.4, 0.2), (x, 0.6, z0 + 0.29), cloth, r=0.085, steps=2, cuts=(4, 3, 1), sides='+y+z+x-x',
                     turn=(-13, 0, 0), shape=puff(0.012, 0.045))
        room.pillow(0.44, 0.44, 0.17, (x0 + 0.43, 0.655, cz + 0.1), Look(CLOTH, '#adbaa0'), turn=(-20, 24, 4))
        room.pillow(0.36, 0.36, 0.15, (x0 + 0.72, 0.6, cz + 0.2), Look(LINEN, '#e2b5a3'), turn=(-26, 8, -7))
        room.pillow(0.44, 0.44, 0.17, (x1 - 0.42, 0.655, cz + 0.08), Look(CLOTH, '#dccbb1'), turn=(-20, -20, -3))
        throw(room, x0, cz)


def bench(room):
    """A low oak bench in front of the window, with a pad to sit on."""
    # So close to the wall that no stripe of sun slips through behind it.
    x0, x1, z0, z1 = -2.84, -1.1, -2.5, -2.04
    cx, cz, wide, deep = (x0 + x1) / 2, (z0 + z1) / 2, x1 - x0, z1 - z0
    wood = Look(OAK, '#dcc09a')
    with room.group('bench'):
        room.box((wide, 0.035, deep), (cx, 0.34, cz), wood, r=0.008, cuts=(2, 1, 1))
        for x in (x0 + 0.16, x1 - 0.16):
            room.box((0.03, 0.335, deep - 0.06), (x, 0.155, cz), Look(OAK, '#d3b58c', turned=True), r=0.006, sides='+x-x+z-z', detail=0.8)
        # The pad reaches into the wood. If it only touched it, there would be a black line all along its round edge.
        room.box((wide - 0.04, 0.065, deep - 0.03), (cx, 0.38, cz), Look(CLOTH, '#efeae1'), r=0.03, steps=2, cuts=(6, 1, 2), sides='+x-x+y+z-z')
        room.pillow(0.42, 0.42, 0.16, (x0 + 0.27, 0.605, cz - 0.03), Look(LINEN, '#efe6d8'), turn=(-16, 38, 3))
        nest(room, (x1 - 0.36, 0.41, cz))


def nest(room, at):
    """A small round bed that is just the right size for a cat."""
    x, y, z = at
    fleece = Look(CLOTH, '#ead3c6')
    turn = np.linspace(-0.5, 1.12, 9) * math.pi
    ring = [(0.145 + 0.062 * math.cos(a), 0.055 + 0.055 * math.sin(a)) for a in turn]
    room.lathe(ring, (x, y, z), fleece, around=26, squash=(1.12, 0.95))
    room.disc(0.13, (x, y + 0.028, z), fleece, around=18, turn=(0, 0, 0))


def throw(room, sofa_left, cz):
    """A knitted blanket over the arm of the sofa, a little crooked."""
    x = sofa_left
    # The way it takes, from outside over the arm and down onto the seat, a finger above the cloth.
    way = [(x - 0.012, 0.2), (x - 0.013, 0.3), (x - 0.013, 0.42), (x - 0.008, 0.5), (x + 0.025, 0.555), (x + 0.07, 0.576), (x + 0.13, 0.577),
           (x + 0.18, 0.558), (x + 0.21, 0.515), (x + 0.225, 0.47), (x + 0.27, 0.456), (x + 0.36, 0.459), (x + 0.45, 0.462)]
    random = dice('throw')
    across = np.linspace(-0.5, 0.5, 11)
    way = smooth(way, 2)
    ahead = np.gradient(way, axis=0)
    away = np.stack([-ahead[:, 1], ahead[:, 0]], -1) / np.linalg.norm(ahead, axis=1, keepdims=True)
    points = np.empty((len(way), len(across), 3))
    for row, ((px, py), (nx, ny)) in enumerate(zip(way, away)):
        t = row / (len(way) - 1)
        wide = 0.44 * (1 - 0.1 * math.sin(math.pi * t))
        # Folds run along the blanket; its edges lie down on the cloth.
        lift = 0.008 + 0.007 * np.sin(across * 13 + 1.2 + 0.9 * t) * (0.5 + 0.5 * abs(2 * t - 1))
        lift = np.where(np.abs(across) > 0.49, -0.006, lift)
        points[row] = np.stack([px + nx * lift, py + ny * lift, cz + 0.13 - 0.07 * t + across * wide], -1)
    wool = Look(KNIT, '#d9a78c')
    room.grid(points, wool)
    # Fringes at the end that hangs down and at the one on the seat.
    for step in np.linspace(-0.46, 0.46, 17):
        z, turn = 0.13 - step * 0.44, random.uniform(-5, 5)
        room.box((0.004, 0.05, 0.011), (x - 0.015, 0.178, cz + z), Look(color='#d9a78c'), sides='-x+z-z', turn=(0, 0, turn), detail=0.4)
        room.box((0.045, 0.004, 0.011), (x + 0.47, 0.468, cz + z - 0.07), Look(color='#d9a78c'), sides='+y+z', turn=(0, 2 * turn, 0), detail=0.4)


def ledge(room):
    """A picture ledge above the sofa: prints that lean, a vase, a few small things."""
    x0, x1, y = 1.38, 2.86, 1.0
    wood = Look(OAK, '#dcc09a')
    with room.group('ledge', 'back'):
        room.box((x1 - x0, 0.02, 0.1), ((x0 + x1) / 2, y - 0.01, BACK + 0.05), wood, r=0.003, sides='+y+z-y+x-x', cuts=(2, 1, 1))
        room.box((x1 - x0, 0.034, 0.011), ((x0 + x1) / 2, y - 0.004, BACK + 0.1), wood, r=0.003, sides='+z+y-z+x-x', cuts=(2, 1, 1))
        framed(room, (1.80, y, BACK + 0.036), 0.43, 0.57, PRINT_CAT, '#d8bb93', lean=3.4)
        framed(room, (2.21, y, BACK + 0.05), 0.27, 0.35, PRINT_ARCH, '#f4f1ea', lean=6)
        vase = [(0.026, 0.0), (0.038, 0.02), (0.044, 0.05), (0.036, 0.085), (0.018, 0.112), (0.015, 0.128), (0.019, 0.138),
                (0.013, 0.134), (0.011, 0.11)]
        room.lathe(vase, (2.52, y, BACK + 0.055), Look(color='#ece3d6'), around=18)
        random = dice('twigs')
        for index in range(7):
            twig(room, (2.52, y + 0.12, BACK + 0.055), random.uniform(0, 6.28), 0.16 + 0.06 * index / 7, 0.22 + 0.16 * random.random(), random)
        for thick, long_, color, turn in ((0.024, 0.155, '#c9d0c0', 3), (0.02, 0.14, '#e2b7a2', -6), (0.028, 0.125, '#f0e8da', 2)):
            at = (2.70, y + thick / 2, BACK + 0.054)
            room.box((long_, thick, 0.085), at, Look(color=color), r=0.002, turn=(0, turn, 0), sides='+x-x+y+z', detail=0.8)
            y += thick


def framed(room, foot, width, height, print_, color, lean=0, side=0):
    """A framed print that stands at `foot`, leans back by `lean` degrees and is turned around y by `side`."""
    paint = OAK if color != '#f4f1ea' else PLAIN
    turn, bar = (-lean, side, 0), 0.017
    at = lambda dx, dy, dz: placed([[dx, dy, dz]], foot, turn)[0]
    for dy in (bar / 2, height - bar / 2):
        room.box((width, bar, 0.022), at(0, dy, 0.011), Look(paint, color), turn=turn, sides='+z+y-y+x-x', detail=0.9)
    for dx in (-width / 2 + bar / 2, width / 2 - bar / 2):
        room.box((bar, height - 2 * bar, 0.022), at(dx, height / 2, 0.011), Look(paint, color, turned=True), turn=turn, sides='+z+x-x', detail=0.9)
    # The print and the white mat around it are one surface, so that light runs over both without a seam.
    w, h = width - 2 * bar, height - 2 * bar
    flat, faces, middles = cells((-w / 2, -0.43 * w, 0.43 * w, w / 2), (0, 0.07 * h, 0.93 * h, h))
    surface, tint = np.tile(PLAIN.at(0.5, 0.5), (len(flat), 1)), np.tile(linear('#fbf9f5'), (len(flat), 1))
    inner = np.repeat((np.abs(middles - (0, h / 2)) < 0.01).all(1), 4)
    surface[inner], tint[inner] = print_.at(np.array([0, 1, 1, 0.0]), np.array([1, 1, 0, 0.0])), 1
    points = np.column_stack([flat[:, 0], flat[:, 1] + bar, np.full(len(flat), 0.012)])
    room.add(placed(points, foot, turn), faces, flat, Look(print_), surface=surface, tint=tint, detail=0.7)


def twig(room, base, heading, lean, length, random):
    """A dry stem with small round pods."""
    t = np.linspace(0, 1, 4)
    out = lean * t ** 1.5 * 0.7
    path = np.stack([base[0] + out * math.sin(heading), base[1] - 0.05 + length * t, base[2] + out * (math.cos(heading) * 0.4 + 0.2)], -1)
    room.tube(path, 0.0014, Look(color='#a98a66'), around=3, detail=0.3)
    for share in (0.62, 0.78, 0.9, 1.0):
        spot = np.array([np.interp(share, t, path[:, i]) for i in range(3)])
        spot += random.uniform(-0.012, 0.012, 3)
        size = random.uniform(0.007, 0.011)
        pod = [(0, -size), (size * 0.8, -size * 0.3), (size * 0.8, size * 0.4), (0, size)]
        room.lathe(pod, spot, Look(color='#d9b08f' if random.random() < 0.6 else '#e8cfae'), around=5, detail=0.5)


def pot(room, at, radius, height, look):
    """A round pot with a soft lip, filled with earth."""
    x, y, z = at
    profile = ((0.7, 0), (0.8, 0.12), (0.97, 0.6), (1, 0.94), (0.985, 1), (0.9, 0.985), (0.87, 0.86))
    room.lathe([(radius * out, height * up) for out, up in profile], at, look, around=24)
    room.disc(radius * 0.88, (x, y + height * 0.86, z), Look(color='#6d5a49'), around=14, detail=0.4)


GREENS = ('#8dab7c', '#a0bc8c', '#7c9c6f', '#adc69a', '#88a879')


def small_plant(room):
    """A round-leaved plant on an oak stool, between the lamp and the curtain."""
    x, z = STOOL
    with room.group('plant'):
        room.lathe([(0.15, 0.0), (0.158, 0.006), (0.158, 0.022), (0.15, 0.028)], (x, 0.38, z), Look(OAK, '#dcc09a'), around=28)
        room.disc(0.15, (x, 0.408, z), Look(OAK, '#dcc09a'), around=28)
        for index in range(3):
            angle = math.radians(120 * index + 30)
            leg = [(x + out * math.sin(angle), up, z + out * math.cos(angle)) for out, up in ((0.135, BOARDS), (0.095, 0.384))]
            room.tube(leg, (0.0105, 0.0135), Look(OAK, '#d3b58c'), around=8, detail=0.7)
        pot(room, (x, 0.408, z), 0.088, 0.15, Look(color='#e9d8cb'))
        random = dice('small plant')
        for index in range(16):
            heading = index * 2.39996 + random.uniform(-0.2, 0.2)
            share = index / 15
            reach, rise = 0.15 * (1.05 - 0.75 * share) + 0.02, 0.1 + 0.4 * share ** 0.9
            base = np.array([x, 0.535, z])
            tip = base + (reach * math.sin(heading), rise, reach * math.cos(heading))
            middle = (base + tip) / 2 + (0, 0.03, 0)
            room.tube(smooth([base, middle, tip], 2), np.linspace(0.003, 0.002, 5), Look(color='#93a273'), around=3, detail=0.3)
            length, width, twist = 0.15 + 0.035 * random.random(), 0.105 + 0.02 * random.random(), random.uniform(-0.25, 0.25)
            green = Look(LEAF, GREENS[index % 5], stuff='leaf', spread=0.1)
            room.leaf(tip, heading, 0.75 * share, length, width, green, droop=0.95, fold=0.16, cuts=8, tip=0.66, twist=twist)


def tall_plant(room):
    """Large leaves on long stems, in a basket in the corner between the two windows."""
    x, z = -3.1, -1.5
    with room.group('tall plant', detail=0.75):
        basket = [(0.15, 0), (0.185, 0.05), (0.205, 0.16), (0.195, 0.27), (0.18, 0.32), (0.168, 0.32), (0.165, 0.27)]
        room.lathe(basket, (x, BOARDS, z), Look(WEAVE, '#d8bd97'), around=26)
        room.disc(0.17, (x, 0.26, z), Look(color='#6d5a49'), around=14, detail=0.4)
        random = dice('tall plant')
        for index in range(14):
            heading = index * 2.39996 + 0.4
            share = index / 13
            high, out = 0.42 + 0.86 * share + random.uniform(-0.05, 0.05), 0.33 - 0.17 * share
            # It grows towards the room; what turns to the wall stays short.
            lean, wall = np.array([0.07, 0, 0.03]), max(0, -math.sin(heading))
            out *= 1 - 0.55 * wall
            base = np.array([x, 0.25, z]) + np.array([math.sin(heading), 0, math.cos(heading)]) * 0.04
            tip = base + (out * math.sin(heading), high, out * math.cos(heading)) + lean * high
            stem = smooth([base, base * 0.55 + tip * 0.45 + (0, 0.1, 0), tip], 3)
            room.tube(stem, np.linspace(0.009, 0.005, 7), Look(color='#8fa372'), around=5, detail=0.4)
            length, width = (0.46 + 0.12 * random.random()) * (1 - 0.35 * wall), 0.22 + 0.05 * random.random()
            twist, green = random.uniform(-0.2, 0.2), Look(LEAF, GREENS[(index * 2) % 5], stuff='leaf', spread=0.08)
            room.leaf(tip, heading, 0.55 + 0.45 * share, length, width, green, droop=1.35, fold=0.22, cuts=9, tip=0.72, twist=twist)


BOOKS = ('#e8dfd0', '#c5cdb9', '#dfb7a3', '#f1ebdf', '#b9c4cc', '#d6c2a2', '#a8b39b', '#c98f78', '#efe2cf', '#8f9a9c')


def books(room, x, y, z0, z1, random, deep=0.17):
    """A row of books on a shelf of the right wall; their spines look into the room.
    They stand a hair apart, no more: a gap that is thinner than a pixel breaks up into dots."""
    z = z0
    while z < z1 - 0.02:
        thick, tall = random.uniform(0.017, 0.042), random.uniform(0.16, 0.25)
        depth = deep * random.uniform(0.8, 1)
        at = (x + depth / 2 + random.uniform(0, 0.012), y + tall / 2, z + thick / 2)
        room.box((depth, tall, thick - 0.0003), at, Look(color=BOOKS[random.integers(len(BOOKS))]), sides='-x+y+z-z', detail=0.6)
        z += thick


def shelves(room):
    """An open oak shelf on the right wall, for whoever looks at her from the other side."""
    wood, side = Look(OAK, '#dcc09a'), Look(OAK, '#d6b991', turned=True)
    deep, x = 0.3, RIGHT - 0.15
    z0, z1, levels = -1.55, 0.65, (0.09, 0.47, 0.85, 1.23, 1.61)
    middle = (z0 + z1) / 2
    with room.group('shelves', 'right', detail=0.55):
        for z in (z0, middle, z1):
            room.box((deep, levels[-1] - BOARDS + 0.02, 0.024), (x, (levels[-1] + BOARDS + 0.02) / 2, z), side, sides='-x+z-z+y')
        for y in levels:
            for a, b in ((z0 + 0.012, middle - 0.012), (middle + 0.012, z1 - 0.012)):
                room.box((deep, 0.022, b - a), (x, y, (a + b) / 2), Look(OAK, '#dcc09a', turned=True), sides='-x+y-y')
                if y == levels[0]:
                    # A plinth, or a strip of dark wall would show above the floor.
                    room.box((0.02, y - BOARDS, b - a), (x - deep / 2 + 0.05, (y + BOARDS) / 2, (a + b) / 2), wood, sides='-x')
        random = dice('shelves')
        front, up = RIGHT - 0.29, [level + 0.011 for level in levels]
        books(room, front, up[3], z0 + 0.03, z0 + 0.52, random)
        books(room, front, up[2], middle + 0.4, z1 - 0.03, random)
        books(room, front, up[1], z0 + 0.03, z0 + 0.36, random)
        books(room, front, up[1], middle + 0.03, middle + 0.5, random)
        for z, y in ((z0 + 0.72, up[3]), (middle + 0.2, up[2])):
            lying(room, front, y, z, random)
        # Baskets and boxes at the bottom.
        for z in (z0 + 0.3, z0 + 0.79, middle + 0.3, middle + 0.79):
            room.box((0.25, 0.24, 0.4), (RIGHT - 0.16, up[0] + 0.12, z), Look(WEAVE, '#dcc39d' if z < middle else '#ece5da'), r=0.02, sides='-x+y+z-z')
        vases(room, front, up, middle, z0, z1)
        # Two prints on the wall next to it.
        for z, print_ in ((1.35, PRINT_ARCH), (1.98, PRINT_TWIG)):
            framed(room, (RIGHT - 0.002, 1.0, z), 0.5, 0.68, print_, '#d8bb93', side=-90)
        trailing_plant(room, (RIGHT - 0.17, up[4], z0 + 0.3), RIGHT - 0.3)


def trailing_plant(room, at, edge):
    """A pot on top of the shelf. Its shoots run over the rim and hang down in front of the board, which ends at `edge`."""
    x, y, z = at
    pot(room, at, 0.075, 0.12, Look(color='#f3eee6'))
    random = dice('trailing plant')

    def leaf(spot, heading, rise, length):
        green = Look(LEAF, GREENS[random.integers(len(GREENS))], stuff='leaf', spread=0.1)
        room.leaf(spot, heading, rise, length, length * 0.78, green, droop=1.15, fold=0.18, cuts=4, tip=0.62, twist=random.uniform(-0.3, 0.3))

    for index in range(9):
        heading, out = index * 2.39996, 0.055 - 0.005 * index
        leaf((x + out * math.sin(heading), y + 0.11 + 0.005 * index, z + out * math.cos(heading)), heading, 0.5 + 0.07 * index, 0.08)
    for side, fall in ((-1.0, 0.17), (-0.45, 0.43), (0.1, 0.24), (0.5, 0.36), (1.05, 0.13)):
        path = [(x, y + 0.1, z + 0.03 * side), (x - 0.068, y + 0.135, z + 0.05 * side), (x - 0.105, y + 0.085, z + 0.1 * side),
                (edge - 0.012, y + 0.006, z + 0.13 * side)]
        for down in np.arange(random.uniform(0.05, 0.11), fall, 0.08):
            path.append((edge - 0.012 - random.uniform(0, 0.012), y - down, z + 0.13 * side + random.uniform(-0.018, 0.018)))
        shoot = smooth(path, 2)
        room.tube(shoot, 0.0022, Look(color='#93a273'), around=3, detail=0.3)
        for index, spot in enumerate(shoot[3:]):
            turn = (0.8 if index % 2 else -0.8) + random.uniform(-0.45, 0.45)
            leaf(spot, -math.pi / 2 + turn, random.uniform(-0.4, 0.3), random.uniform(0.066, 0.082) - 0.002 * index)


def lying(room, x, y, z, random):
    """Two or three books that lie on each other."""
    for _ in range(3):
        thick = random.uniform(0.02, 0.034)
        size, cover = (0.16, thick, 0.22 * random.uniform(0.85, 1)), Look(color=BOOKS[random.integers(len(BOOKS))])
        room.box(size, (x + 0.09, y + thick / 2, z), cover, turn=(0, random.uniform(-7, 7), 0), sides='-x+y+z-z')
        y += thick


def vases(room, x, up, middle, z0, z1):
    clay, cream, sage = Look(color='#d9a58c'), Look(color='#f2ece1'), Look(color='#b9c4ad')
    slim = [(0.05, 0), (0.075, 0.05), (0.07, 0.12), (0.035, 0.18), (0.03, 0.21), (0.036, 0.22), (0.026, 0.21)]
    wide = [(0.06, 0), (0.085, 0.06), (0.06, 0.13), (0.045, 0.14), (0.04, 0.12)]
    beaker = [(0.045, 0), (0.05, 0.09), (0.05, 0.1), (0.043, 0.1), (0.042, 0.03)]
    room.lathe(smooth(slim, 2), (x + 0.13, up[3], middle + 0.2), clay, around=18)
    room.lathe(smooth(wide, 2), (x + 0.13, up[3], middle + 0.42), cream, around=18)
    room.lathe(beaker, (x + 0.12, up[2], z0 + 0.25), sage, around=16)
    framed(room, (x + 0.09, up[2], z0 + 0.62), 0.27, 0.33, PRINT_TWIG, '#f4f1ea', lean=8, side=-90)
    sitting_cat(room, (x + 0.12, up[3], z1 - 0.24))


def sitting_cat(room, at):
    """A small white china cat, as a quiet greeting."""
    china = Look(color='#fbf8f2')
    x, y, z = at
    room.lathe([(0.043, 0.0), (0.05, 0.018), (0.045, 0.05), (0.031, 0.085), (0.022, 0.1)], at, china, around=16, squash=(1.0, 0.9))
    room.lathe([(0.0, -0.031), (0.022, -0.024), (0.034, -0.004), (0.031, 0.016), (0.017, 0.028), (0.0, 0.031)], (x - 0.004, y + 0.122, z), china, around=16)
    for side in (-1, 1):
        room.lathe([(0.013, 0.0), (0.0, 0.03)], (x - 0.004, y + 0.142, z + side * 0.018), china, around=6, turn=(side * 16, 0, 0))
    tail = [(0.03, 0.012, 0.03), (0.0, 0.011, 0.058), (-0.04, 0.01, 0.045), (-0.055, 0.01, 0.015)]
    room.tube(np.array(tail) + at, (0.011, 0.011, 0.01, 0.006), china, around=6)


KITCHEN = (-2.3, 1.0)


def front(room, span, lines, z, look, shade=0.8):
    """Doors and drawers as one flat front that looks along -z; `lines` are the gaps between them, as (x0, x1, y0, y1).
    They are only painted: a real gap is narrower than a texel of light and would bake as a black line."""
    # Seen from inside the room, right is towards -x.
    xs = sorted({*(-x for x in span[:2]), *(-x for line in lines for x in line[:2])})
    ys = sorted({*span[2:], *(y for line in lines for y in line[2:])})
    flat, faces, middles = cells(xs, ys)
    tone = [shade if any(a < -x < b and c < y < d for a, b, c, d in lines) else 1 for x, y in middles]
    points = np.column_stack([-flat[:, 0], flat[:, 1], np.full(len(flat), z)])
    room.add(points, faces, flat, look, tint=look.tint(room.random) * np.repeat(tone, 4)[:, None])


def kitchen(room):
    """What she sees and the usual camera does not: a white kitchen line, a tall cupboard and the door."""
    x0, x1 = KITCHEN
    face, white, wood, brass = FRONT - 0.6, Look(color='#f4f2ed'), Look(OAK, '#dcc09a'), Look(color='#cfae7a')
    with room.group('kitchen', 'front', detail=0.5):
        room.box((x1 - x0 + 0.68, 0.11, 0.02), ((x0 + x1 + 0.68) / 2, 0.043, face + 0.05), Look(color='#dcd6cc'), sides='-z')
        units, gap = 5, 0.003
        wide = (x1 - x0) / units
        lines = [(x0 + i * wide - gap, x0 + i * wide + gap, 0.09, 0.87) for i in range(1, units)]
        # Drawers in the middle, doors at both ends.
        lines += [(x0 + wide, x1 - wide, y - gap, y + gap) for y in (0.477, 0.672)]
        front(room, (x0, x1, 0.09, 0.87), lines, face, white)
        for index in range(units):
            cx = x0 + (index + 0.5) * wide
            if index in (0, units - 1):
                room.box((0.009, 0.14, 0.012), (cx + (0.24 if index else -0.24), 0.76, face - 0.016), brass, sides='-z+x-x+y-y')
            else:
                for y in (0.44, 0.637, 0.835):
                    room.box((0.14, 0.009, 0.012), (cx, y, face - 0.016), brass, sides='-z+x-x+y-y')
        # What stands next to the doors stands a hair in front of them and over their edge. If the edges only met, the dark behind them would
        # show through in dots.
        over, ahead = 0.003, face - 0.001
        deep, center = FRONT - ahead, (FRONT + ahead) / 2
        room.box((0.02 + over, 0.88, deep), (x0 - 0.01 + over / 2, 0.43, center), white, sides='-x-z')
        room.box((x1 - x0 + 0.03, 0.038, 0.62), ((x0 + x1 - 0.03) / 2, 0.889, face + 0.29), wood, r=0.005, sides='-z+y-y-x', cuts=(3, 1, 1))
        tile(room, x0, x1)
        room.box((2.3, 0.03, 0.22), (x0 + 1.25, 1.46, FRONT - 0.11), wood, r=0.004, sides='-z+y-y+x-x', cuts=(2, 1, 1))
        room.box((2.1, 0.008, 0.02), (x0 + 1.25, 1.441, FRONT - 0.05), Look(color='#f3eee4', stuff='strip', glow=1.0), sides='-y-z')
        crockery(room, x0)
        # Sink and tap.
        room.box((0.5, 0.008, 0.38), (-0.65, 0.911, face + 0.31), Look(color='#e2dfd9'), r=0.003, sides='+y-z+x-x')
        room.box((0.44, 0.004, 0.32), (-0.65, 0.917, face + 0.31), Look(color='#bdb9b2'), sides='+y')
        tap = ((0.9, 0.09), (1.15, 0.09), (1.21, 0.13), (1.215, 0.19), (1.17, 0.23))
        room.tube([(-0.65, up, FRONT - out) for up, out in tap], 0.011, brass, around=7)
        # The tall cupboard. Its left side begins at the counter, further down the other doors are in front of it.
        start, end, high = x1 - over, x1 + 0.68, 2.2
        joints = [(start, end, 1.34 - gap, 1.34 + gap), (start, start + 2 * gap, 0.09, 0.87)]
        front(room, (start, end, 0.09, high), joints, ahead, white)
        for low, sides in ((BOARDS, '+x+y'), (0.87, '-x')):
            room.box((end - start, high - low, deep), ((start + end) / 2, (high + low) / 2, center), white, sides=sides)
        for y in (1.2, 1.49):
            room.box((0.009, 0.16, 0.012), (x1 + 0.05, y, face - 0.016), brass, sides='-z+x-x+y-y')
    with room.group('door', 'front', detail=0.5):
        door(room, 2.68)


def tile(room, x0, x1):
    """The wall between counter and shelf."""
    corner = np.array([[[x1, 0.908, FRONT - 0.006], [x0, 0.908, FRONT - 0.006]], [[x1, 1.445, FRONT - 0.006], [x0, 1.445, FRONT - 0.006]]])
    room.grid(corner, Look(color='#f0f1ec'))


def crockery(room, x0):
    """Cups, bowls, jars and a kettle: a kitchen somebody uses.
    None of them has an underside: nobody sees it, and it would lend its black to the light on their walls."""
    cream, sage, blush, sand = (Look(color=c) for c in ('#f6f1e8', '#bcc8b0', '#e4bda9', '#dcc9ab'))
    y, z = 1.476, FRONT - 0.11
    cup = [(0.028, 0), (0.038, 0.02), (0.04, 0.08), (0.036, 0.08), (0.034, 0.02)]
    bowl = [(0.035, 0), (0.07, 0.03), (0.085, 0.062), (0.08, 0.062), (0.062, 0.03)]
    jar = [(0.05, 0), (0.053, 0.01), (0.053, 0.13), (0.045, 0.142), (0.04, 0.142), (0.04, 0.165), (0.0, 0.168)]
    for at, profile, look in (
        (0.18, cup, blush), (0.3, cup, cream), (0.42, cup, sage), (0.68, bowl, cream), (0.68, bowl, sage), (1.02, jar, sand),
        (1.16, jar, cream), (1.3, jar, sand), (1.72, bowl, blush), (1.98, cup, cream), (2.1, cup, blush),
    ):
        lift = 0.03 if (profile is bowl and look is sage) else 0
        room.lathe(profile, (x0 + at, y + lift, z), look, around=12)
    kettle = [(0.084, 0), (0.09, 0.012), (0.09, 0.04), (0.083, 0.095), (0.07, 0.138), (0.048, 0.163), (0.014, 0.173), (0.012, 0.181),
              (0.017, 0.19), (0.0, 0.197)]
    room.lathe(kettle, (x0 + 0.42, 0.908, FRONT - 0.3), Look(color='#d5dccb'), around=18)
    room.box((0.3, 0.02, 0.2), (0.35, 0.918, FRONT - 0.24), Look(OAK, '#cda97c'), sides='+y-z+x-x')
    pot(room, (0.76, 0.908, FRONT - 0.2), 0.065, 0.11, cream)
    random = dice('herbs')
    for index in range(16):
        heading = index * 2.4
        tip = np.array([0.76, 1.02, FRONT - 0.2]) + (0.05 * math.sin(heading), 0.02 + 0.007 * index, 0.05 * math.cos(heading))
        green = Look(LEAF, GREENS[index % 5], stuff='leaf', spread=0.1)
        room.leaf(tip, heading, 0.8, 0.07, 0.045, green, droop=1.1, cuts=3, tip=0.6, twist=random.uniform(-0.3, 0.3))


def door(room, x):
    """The door to the rest of the flat. Door and frame are one front: a frame of its own would be three texels wide, and spotted."""
    trim, brass = Look(color=TRIM), Look(color='#cfae7a')
    wide, tall, frame, deep, gap = 0.86, 2.06 + BOARDS, 0.075, 0.018, 0.005
    x0, x1 = x - wide / 2, x + wide / 2
    lines = [(x0 - gap, x1 + gap, tall, tall + gap), (x0 - gap, x0, BOARDS, tall), (x1, x1 + gap, BOARDS, tall)]
    # Two sunken panels, each a thin line around a field.
    for y0, y1 in ((0.17, 0.84), (1.02, 1.9)):
        a, b, line = x0 + 0.13, x1 - 0.13, 0.009
        lines += [(a, b, y0, y0 + line), (a, b, y1 - line, y1), (a, a + line, y0, y1), (b - line, b, y0, y1)]
    front(room, (x0 - frame, x1 + frame, BOARDS, tall + frame), lines, FRONT - deep, trim, shade=0.84)
    room.box((wide + 2 * frame, tall + frame - BOARDS, deep), (x, (tall + frame + BOARDS) / 2, FRONT - deep / 2), trim, sides='+x-x+y')
    grip = x1 - 0.065
    room.lathe([(0.024, 0.0), (0.024, 0.008), (0.0, 0.009)], (grip, 1.0, FRONT - deep), brass, around=14, turn=(-90, 0, 0))
    lever = ((0, 0.022), (0, 0.065), (0.02, 0.07), (0.115, 0.07))
    room.tube([(grip - along, 1.0, FRONT - out) for along, out in lever], 0.008, brass, around=7)


TABLE = (2.42, 3.5)
#: The paper lamp above the table: height of its middle, radius.
PAPER = (1.86, 0.21)


def dining(room):
    """A small round table with two chairs, and a paper lamp over it."""
    x, z = TABLE
    with room.group('table', detail=0.5):
        room.lathe([(0.44, 0.705), (0.475, 0.712), (0.48, 0.722), (0.475, 0.735)], (x, 0, z), Look(OAK, '#dfc49f'), around=36)
        room.disc(0.475, (x, 0.735, z), Look(OAK, '#dfc49f'), around=36)
        room.disc(0.44, (x, 0.705, z), Look(OAK, '#dfc49f'), around=36, facing=-1, detail=0.4)
        foot = [(0.24, 0.0), (0.235, 0.012), (0.06, 0.03), (0.04, 0.08), (0.035, 0.4), (0.05, 0.66), (0.12, 0.706)]
        bowl = [(0.0, 0.0), (0.05, 0.0), (0.1, 0.035), (0.125, 0.07), (0.12, 0.072), (0.09, 0.035), (0.0, 0.015)]
        fruit = [(0, -0.034), (0.026, -0.022), (0.036, 0.002), (0.024, 0.026), (0, 0.032)]
        room.lathe(foot, (x, BOARDS, z), Look(color='#f4f1eb'), around=20)
        room.lathe(bowl, (x - 0.05, 0.735, z + 0.05), Look(color='#ecd9c8'), around=20)
        for angle, tone in ((0.3, '#e0a37d'), (2.3, '#e8b98a'), (4.4, '#c9cf9f')):
            at = (x - 0.05 + 0.04 * math.sin(angle), 0.795, z + 0.05 + 0.04 * math.cos(angle))
            room.lathe(fruit, at, Look(color=tone), around=10)
        chair(room, (x - 0.42, z - 0.5), 40)
        chair(room, (x + 0.52, z + 0.42), 232)
    with room.group('paper lamp', 'high', detail=0.5):
        y, radius = PAPER
        ball = [(radius * math.cos(a), y + radius * 0.86 * math.sin(a)) for a in np.linspace(-0.5, 0.5, 11) * math.pi * 0.94]
        paper = Look(LINEN, '#f7efe2', stuff='paper', glow=1.0)
        room.lathe(ball, (x, 0, z), paper, around=28, surface=wrapped(LINEN, len(ball), 28, 4))
        room.tube([(x, y + radius * 0.84, z), (x, (y + HIGH) / 2, z), (x, HIGH, z)], 0.0025, Look(color='#efeae2'), around=4)
        room.lathe([(0.045, 0.0), (0.045, 0.02), (0.0, 0.021)][::-1], (x, HIGH - 0.021, z), Look(color='#f4f1eb'), around=14)


def chair(room, spot, turn):
    """A round-backed chair: a soft seat on oak legs."""
    x, z = spot
    wood, cloth = Look(OAK, '#d6b991'), Look(CLOTH, '#ece4d7')
    a = math.radians(turn)
    at = lambda px, pz: (x + px * math.cos(a) + pz * math.sin(a), z - px * math.sin(a) + pz * math.cos(a))
    for px in (-1, 1):
        for pz in (-1, 1):
            foot, head = at(px * 0.215, pz * 0.205), at(px * 0.17, pz * 0.165)
            room.tube([(foot[0], BOARDS, foot[1]), (head[0], 0.43, head[1])], (0.0105, 0.015), wood, around=7, detail=0.7)
    room.box((0.44, 0.055, 0.43), (x, 0.452, z), cloth, r=0.026, steps=2, cuts=(2, 1, 2), turn=(0, turn, 0))
    # The back: a curved band around the rear of the seat.
    s = np.linspace(-1, 1, 11)
    angle = math.pi + s * 1.12
    rows = []
    for out, up in ((0.252, 0.6), (0.262, 0.61), (0.268, 0.68), (0.262, 0.755), (0.25, 0.77), (0.236, 0.755), (0.23, 0.68), (0.236, 0.61), (0.252, 0.6)):
        sag = up - 0.03 * (np.abs(s) ** 3)
        px, pz = out * np.sin(angle), out * np.cos(angle)
        spots = [at(p, q) for p, q in zip(px, pz)]
        rows.append([(sx, h, sz) for (sx, sz), h in zip(spots, sag)])
    room.grid(np.array(rows), Look(OAK, '#dcc09a'))
    for side in (-0.62, 0.62):
        px, pz = 0.247 * math.sin(math.pi + side), 0.247 * math.cos(math.pi + side)
        low, high = at(px * 0.86, pz * 0.86), at(px, pz)
        room.tube([(low[0], 0.44, low[1]), (high[0], 0.63, high[1])], 0.0095, wood, around=6, detail=0.6)


# ---------------------------------------------------------------------------------------------- the light sheet


def pack(room):
    """Gives every piece its rectangle on the light sheet, as large as they all fit."""
    pieces = room.every()
    sizes = np.array([np.ptp(piece.chart, axis=0) * piece.detail for piece in pieces])
    # A window leaves a hole in the pattern of its wall; small things can live there.
    low, high, best = 20.0, 400.0, None
    guess = math.sqrt(LIGHT_SIZE ** 2 * 0.82 / sizes.prod(1).sum())
    for _ in range(9):
        spots = lay_out(np.maximum(np.round(sizes * guess), 2).astype(int) + 2 * PADDING, LIGHT_SIZE)
        if spots is None:
            high = guess
        else:
            low, best = guess, (guess, spots)
        guess = (low + high) / 2 if best else guess * 0.93
        if best and high - low < 0.6:
            break
    scale, spots = best
    for piece, size, (x, y, turned) in zip(pieces, sizes, spots):
        texels = np.maximum(np.round(size * scale), 2)
        span = np.maximum(np.ptp(piece.chart, axis=0), 1e-9)
        # The rim of a pattern lies in the middle of its outer texels, so nothing beyond them is ever read.
        # For baking it is a hair larger, or some of these middles would count as outside.
        place, hair = piece.chart / span * (texels - 1) + 0.5 + PADDING, (piece.chart / span - 0.5) * 0.03
        if turned:
            place, hair = place[:, ::-1], hair[:, ::-1]
        piece.light = (place + (x, y)) / LIGHT_SIZE
        piece.bake = piece.light + hair / LIGHT_SIZE
    print(f'light sheet: {len(pieces)} patterns, {scale:.0f} texels for a metre')


def lay_out(sizes, side):
    """Max-rects packing, best short side first. Returns x, y and whether it was turned, or None if they do not fit."""
    free = np.array([[0, 0, side, side]])
    spots = [None] * len(sizes)
    for index in np.argsort(-sizes.max(1) * 1000 - sizes.min(1), kind='stable'):
        best = None
        for turned in (False, True):
            w, h = sizes[index][::-1] if turned else sizes[index]
            left = free[:, 2:] - (w, h)
            fits = (left >= 0).all(1)
            if not fits.any():
                continue
            short = np.where(fits, left.min(1) * 10000 + left.max(1), np.iinfo(np.int64).max)
            at = int(short.argmin())
            if best is None or short[at] < best[0]:
                best = (short[at], free[at, 0], free[at, 1], w, h, turned)
        if best is None:
            return None
        _, x, y, w, h, turned = best
        spots[index] = (x, y, turned)
        fx, fy, fw, fh = free.T
        hit = (fx < x + w) & (fx + fw > x) & (fy < y + h) & (fy + fh > y)
        pieces = [free[~hit]]
        cx, cy, cw, ch = free[hit].T
        for part in ((cx, cy, x - cx, ch), (x + w + 0 * cx, cy, cx + cw - x - w, ch), (cx, cy, cw, y - cy), (cx, y + h + 0 * cy, cw, cy + ch - y - h)):
            part = np.stack(part, 1)
            pieces.append(part[(part[:, 2] > 4) & (part[:, 3] > 4)])
        free = np.unique(np.concatenate(pieces), axis=0)
        # Drop rectangles that lie inside another one.
        a, b = free[:, None], free[None]
        inside = ((a[..., :2] >= b[..., :2]) & (a[..., :2] + a[..., 2:] <= b[..., :2] + b[..., 2:])).all(-1)
        np.fill_diagonal(inside, False)
        free = free[~inside.any(1)]
    return spots


# ---------------------------------------------------------------------------------------------- baking

#: Light travels along these. The high sun comes over her right shoulder, the low sun through the wide window on the left.
HIGH_SUN = (0.36, -0.92, 0.80)
LOW_SUN = (0.70, -0.085, -0.711)
#: The parts of the light, and how much of it the brightest texel of each picture holds.
PARTS = {'sky': 0.75, 'high-sun': 1.05, 'low-sun': 1.0, 'lamp': 1.6, 'pendant': 0.8}
#: How strong the soft fill is that comes with the light of the sky, and how much colour light picks up where it bounces.
FILL, BOUNCE = 0.28, 0.72
#: How much of the light around it reaches a place that is shut, like the gap between two cushions.
SHUT = 0.5
#: How often the light is baked, with a part of the rays each time: once for each way to mirror the sheet, see Denoiser.clean.
LOOKS = 4
#: The pictures hold the colour of light this much stronger than it is. The page takes it back, and with it most of the error of the coding.
VIVID = 3
#: What shines by itself: the part it belongs to, and how strongly.
SHINING = {'shade': ('lamp', 9.0), 'paper': ('pendant', 11.3)}


def to_blender(points):
    points = np.asarray(points, float)
    return np.stack([points[..., 0], -points[..., 2], points[..., 1]], -1)


class Studio:
    """The same room in Blender, with one material for each kind of stuff and all the lights."""

    def __init__(self, room, surface):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        self.scene = bpy.context.scene
        self.scene.render.engine = 'CYCLES'
        self.scene.world = bpy.data.worlds.new('sky')
        self.target = bpy.data.images.new('light', LIGHT_SIZE, LIGHT_SIZE, float_buffer=True, alpha=False)
        self.target.colorspace_settings.name = 'Non-Color'
        self.surface = bpy.data.images.new('surface', SURFACE_WIDTH, SURFACE_HEIGHT, float_buffer=True, alpha=False)
        self.surface.colorspace_settings.name = 'Non-Color'
        self.surface.pixels.foreach_set(np.dstack([surface[::-1], np.ones(surface.shape[:2])]).astype(np.float32).ravel())
        self.shining = {}
        self.materials = {stuff: self.material(stuff) for stuff in ('solid', 'shell', 'leaf', 'sheer', 'shade', 'paper', 'bulb', 'strip')}
        self.object = self.mesh(room)
        self.outside = self.block_outside()
        self.lights = self.add_lights()
        self.use_card()
        self.pieces = room.every()
        self.wide, self.free = self.find_open()

    def use_card(self):
        cycles = bpy.context.preferences.addons['cycles'].preferences
        for kind in ('OPTIX', 'CUDA', 'HIP', 'METAL', 'ONEAPI'):
            try:
                cycles.compute_device_type = kind
            except TypeError:
                continue
            cycles.get_devices()
            chosen = [device for device in cycles.devices if device.type == kind]
            if chosen:
                for device in cycles.devices:
                    device.use = device in chosen
                self.scene.cycles.device = 'GPU'
                return
        self.scene.cycles.device = 'CPU'

    def material(self, stuff):
        material = bpy.data.materials.new(stuff)
        tree = material.node_tree
        tree.nodes.clear()
        new, link = tree.nodes.new, tree.links.new
        out, tint, sheet, color = new('ShaderNodeOutputMaterial'), new('ShaderNodeVertexColor'), new('ShaderNodeTexImage'), new('ShaderNodeMix')
        # Bounced light keeps only a part of the colour, as if somebody had set the white balance.
        paler = new('ShaderNodeHueSaturation')
        paler.inputs['Saturation'].default_value = BOUNCE
        place = new('ShaderNodeUVMap')
        place.uv_map, tint.layer_name, sheet.image = 'surface', 'tint', self.surface
        link(place.outputs[0], sheet.inputs[0])
        color.data_type, color.blend_type = 'RGBA', 'MULTIPLY'
        color.inputs[0].default_value = 1
        link(tint.outputs['Color'], color.inputs[6])
        link(sheet.outputs['Color'], color.inputs[7])
        link(color.outputs[2], paler.inputs['Color'])

        def mixed(share, a, b):
            node = new('ShaderNodeMixShader')
            if isinstance(share, float):
                node.inputs[0].default_value = share
            else:
                link(share, node.inputs[0])
            link(a.outputs[0], node.inputs[1])
            link(b.outputs[0], node.inputs[2])
            return node

        def lit(kind):
            node = new(kind)
            link(paler.outputs[0], node.inputs[0])
            return node

        shader = lit('ShaderNodeBsdfDiffuse')
        through = {'leaf': 0.3, 'sheer': 0.62}.get(stuff)
        if through:
            shader = mixed(through, shader, lit('ShaderNodeBsdfTranslucent'))
        if stuff == 'sheer':
            shader = mixed(tint.outputs['Alpha'], new('ShaderNodeBsdfTransparent'), shader)
        if stuff == 'shell':
            # For the fill the walls are there to be lit, but light passes them on its way to everything.
            path, through = new('ShaderNodeLightPath'), new('ShaderNodeMath')
            through.operation, through.use_clamp = 'SUBTRACT', True
            link(path.outputs['Is Camera Ray'], through.inputs[1])
            self.open = through.inputs[0]
            shader = mixed(through.outputs[0], shader, new('ShaderNodeBsdfTransparent'))
        if stuff in ('bulb', 'strip'):
            # A bulb must not stand in the way of its own light.
            shader = mixed(0.001, new('ShaderNodeBsdfTransparent'), shader)
        if stuff in SHINING or stuff == 'solid':
            # Light that the cloth lets through is given by the cloth itself. That is far less noisy than letting it seep. Only its outside
            # shines: a paper lamp that is bright within, too, sends specks to wherever a ray happens to find its small opening.
            # And what is solid can shine on its inside, to show which texels lie in there.
            shine, both, strength = new('ShaderNodeEmission'), new('ShaderNodeAddShader'), new('ShaderNodeMath')
            strength.operation, strength.inputs[1].default_value = 'MULTIPLY', 0
            inside = new('ShaderNodeNewGeometry').outputs['Backfacing']
            if stuff in SHINING:
                outside = new('ShaderNodeMath')
                outside.operation, outside.use_clamp = 'SUBTRACT', True
                link(tint.outputs['Alpha'], outside.inputs[0])
                link(inside, outside.inputs[1])
            link(outside.outputs[0] if stuff in SHINING else inside, strength.inputs[0])
            material.cycles.emission_sampling = 'FRONT' if stuff in SHINING else 'NONE'
            link(strength.outputs[0], shine.inputs[1])
            link(shader.outputs[0], both.inputs[0])
            link(shine.outputs[0], both.inputs[1])
            self.shining[stuff] = strength.inputs[1]
            shader = both
        link(shader.outputs[0], out.inputs[0])
        target = new('ShaderNodeTexImage')
        target.image = self.target
        tree.nodes.active = target
        return material

    def mesh(self, room):
        """One mesh of all pieces. Pieces of the same body share their points, so that Blender rounds their edges."""
        points, corners, stuffs, light, surface, tints = [], [], [], [], [], []
        names = list(self.materials)
        count = 0
        bodies = {}
        for piece in room.every():
            bodies.setdefault(piece.body, []).append(piece)
        for pieces in bodies.values():
            every = np.concatenate([piece.points for piece in pieces])
            _, first, same = np.unique(np.round(every, 5), axis=0, return_index=True, return_inverse=True)
            points.append(every[first])
            offset = 0
            for piece in pieces:
                index = same.reshape(-1)[offset:offset + len(piece.points)]
                corners.append(index[piece.faces] + count)
                stuffs.append(np.full(len(piece.faces), names.index(piece.stuff)))
                loops = piece.faces.reshape(-1)
                light.append(piece.bake[loops] * (1, -1) + (0, 1))
                surface.append(piece.surface[loops] * (1, -1) + (0, 1))
                tints.append(piece.tint[loops])
                offset += len(piece.points)
            count += len(first)
        points, corners = to_blender(np.concatenate(points)), np.concatenate(corners)
        mesh = bpy.data.meshes.new('room')
        mesh.vertices.add(len(points))
        mesh.vertices.foreach_set('co', points.astype(np.float32).ravel())
        mesh.loops.add(corners.size)
        mesh.loops.foreach_set('vertex_index', corners.astype(np.int32).ravel())
        mesh.polygons.add(len(corners))
        mesh.polygons.foreach_set('loop_start', np.arange(0, corners.size, 3, dtype=np.int32))
        for material in self.materials.values():
            mesh.materials.append(material)
        mesh.polygons.foreach_set('material_index', np.concatenate(stuffs).astype(np.int32))
        for name, values in (('light', light), ('surface', surface)):
            layer = mesh.uv_layers.new(name=name, do_init=False)
            layer.data.foreach_set('uv', np.concatenate(values).astype(np.float32).ravel())
        mesh.uv_layers['light'].active = mesh.uv_layers['light'].active_render = True
        colors = mesh.color_attributes.new('tint', 'FLOAT_COLOR', 'CORNER')
        colors.data.foreach_set('color', np.concatenate(tints).astype(np.float32).ravel())
        mesh.update(calc_edges=True)
        mesh.polygons.foreach_set('use_smooth', np.ones(len(corners), bool))
        mesh.set_sharp_from_angle(angle=math.radians(52))
        item = bpy.data.objects.new('room', mesh)
        self.scene.collection.objects.link(item)
        bpy.context.view_layer.objects.active = item
        item.select_set(True)
        return item

    def block_outside(self):
        """Closes the room from outside, except for its windows, so that no light leaks in along an edge."""
        points, faces = [], []

        def quad(*corners):
            faces.append(tuple(range(len(points), len(points) + 4)))
            points.extend(corners)

        far = REVEAL + 0.03
        x0, x1, z0, z1, y0, y1 = LEFT - far, RIGHT + far, BACK - far, FRONT + far, BOARDS - 0.05, HIGH + 0.05
        quad((x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1))
        quad((x0, y1, z0), (x1, y1, z0), (x1, y1, z1), (x0, y1, z1))
        quad((x1, y0, z0), (x1, y1, z0), (x1, y1, z1), (x1, y0, z1))
        quad((x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1))

        def around(span, a0, a1, corner):
            """The wall around a hole, and the short tunnel from it to the reveal of the window."""
            h0, h1, b, t = span
            for p, q, r, s in ((a0, h0, y0, y1), (h1, a1, y0, y1), (h0, h1, y0, b), (h0, h1, t, y1)):
                quad(corner(p, r, far), corner(q, r, far), corner(q, s, far), corner(p, s, far))
            near = REVEAL - 0.001
            for (p, r), (q, s) in (((h0, b), (h1, b)), ((h1, b), (h1, t)), ((h1, t), (h0, t)), ((h0, t), (h0, b))):
                quad(corner(p, r, near), corner(q, s, near), corner(q, s, far), corner(p, r, far))

        around(BACK_WINDOW, x0, x1, lambda a, y, out: (a, y, BACK - out))
        around(LEFT_WINDOW, z0, z1, lambda a, y, out: (LEFT - out, y, a))
        mesh = bpy.data.meshes.new('outside')
        mesh.from_pydata([tuple(p) for p in to_blender(points)], [], faces)
        item = bpy.data.objects.new('outside', mesh)
        material = bpy.data.materials.new('outside')
        material.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.7, 0.7, 0.7, 1)
        mesh.materials.append(material)
        self.scene.collection.objects.link(item)
        return item

    def add_lights(self):
        lights = {}

        def new(name, kind, part, at=(0, 0, 0), towards=(0, -1, 0), **settings):
            data = bpy.data.lights.new(name, kind)
            for key, value in settings.items():
                setattr(data, key, value)
            item = bpy.data.objects.new(name, data)
            item.location = to_blender(at)
            item.rotation_euler = Vector(to_blender(towards)).to_track_quat('-Z', 'Y').to_euler()
            self.scene.collection.objects.link(item)
            lights.setdefault(part, []).append(item)
            return data

        new('high sun', 'SUN', 'high-sun', towards=HIGH_SUN, energy=math.pi, angle=math.radians(2.2))
        new('low sun', 'SUN', 'low-sun', towards=LOW_SUN, energy=math.pi, angle=math.radians(2.6))
        new('bulb', 'POINT', 'lamp', at=(LAMP[0], SHADE[0] + SHADE[1] * 0.42, LAMP[1]), energy=30, shadow_soft_size=0.035)
        new('strip', 'AREA', 'pendant', at=(KITCHEN[0] + 1.25, 1.43, FRONT - 0.06), towards=(0, -1, -0.25),
            energy=5, shape='RECTANGLE', size=2.1, size_y=0.02)
        # Portals show Cycles where the sky comes in.
        for name, span, at, towards in (
            ('portal back', BACK_WINDOW, lambda a, y: (a, y, BACK - REVEAL + 0.005), (0, 0, 1)),
            ('portal left', LEFT_WINDOW, lambda a, y: (LEFT - REVEAL + 0.005, y, a), (1, 0, 0)),
        ):
            a0, a1, y0, y1 = span
            portal = new(name, 'AREA', 'sky', at=at((a0 + a1) / 2, (y0 + y1) / 2), towards=towards, shape='RECTANGLE', size=a1 - a0, size_y=y1 - y0)
            portal.cycles.is_portal = True
        tree = self.scene.world.node_tree
        tree.nodes.clear()
        new_node, link = tree.nodes.new, tree.links.new
        # A pale sky that is brightest near the horizon, over a city that sends some of its light back.
        kinds = ('OutputWorld', 'Background', 'ValToRGB', 'TexCoord', 'SeparateXYZ')
        out, back, ramp, place, split = (new_node(f'ShaderNode{kind}') for kind in kinds)
        half = new_node('ShaderNodeMath')
        half.operation, half.inputs[1].default_value, half.inputs[2].default_value = 'MULTIPLY_ADD', 0.5, 0.5
        link(place.outputs['Generated'], split.inputs[0])
        link(split.outputs[2], half.inputs[0])
        link(half.outputs[0], ramp.inputs[0])
        stops = ramp.color_ramp.elements
        stops[0].position, stops[0].color = 0.0, (0.3, 0.3, 0.3, 1)
        stops[1].position, stops[1].color = 1.0, (0.8, 0.8, 0.8, 1)
        for position, value in ((0.47, 0.42), (0.51, 1.1)):
            stops.new(position).color = (value, value, value, 1)
        link(ramp.outputs[0], back.inputs[0])
        # The fill: soft light from everywhere, a little more of it from the camera's side and from above.
        fill, towards, amount, choice = (new_node(f'ShaderNode{kind}') for kind in ('Background', 'VectorMath', 'Math', 'MixShader'))
        towards.operation, towards.inputs[1].default_value = 'DOT_PRODUCT', to_blender((0, 0.15, 0.3))
        amount.inputs[1].default_value = 0.54
        link(place.outputs['Generated'], towards.inputs[0])
        link(towards.outputs['Value'], amount.inputs[0])
        link(amount.outputs[0], fill.inputs[1])
        link(back.outputs[0], choice.inputs[1])
        link(fill.outputs[0], choice.inputs[2])
        link(choice.outputs[0], out.inputs[0])
        self.sky, self.filled = back.inputs[1], choice.inputs[0]
        return lights

    def bake(self, part, samples, seed):
        """The light of one part on every texel, still with its noise, and which texels were measured."""
        self.scene.cycles.seed = seed
        light, known = self.shoot(part, samples)
        if part == 'sky':
            # What a photographer would add, so that the walls with the windows are not gloomy.
            light += FILL * self.shoot('fill', max(64, samples // 4))[0]
        before = None
        for piece in self.pieces:
            spot = area(piece)
            if piece.stuff in ('bulb', 'strip'):
                # It lets nearly everything through, or its light could not leave it, and only noise stays on it. So it borrows light.
                light[spot] = light[area(before)].mean((0, 1))
                continue
            if before is None or piece.body != before.body:
                before = piece
                spots = [area(other) for other in self.pieces if other.body == piece.body]
                lit = np.concatenate([light[spot][self.free[spot]] for spot in spots])
            # Where something touches something else a texel is black, and in a room this bright that looks like a line drawn with a pen.
            # So the more a texel is shut, the more it takes from the light around it. If a whole side is shut it lies deep in a gap,
            # and takes a little less from the other sides.
            own, free = self.wide[spot][..., None], self.free[spot]
            if free.mean() > 0.05:
                light[spot] = own * light[spot] + (1 - own) * SHUT * fill_gaps(light[spot], free)
            elif len(lit):
                light[spot] = own * light[spot] + (1 - own) * SHUT * 0.7 * lit.mean(0)
        return light, known

    def find_open(self):
        """How open the room is above every texel, from 0 inside of something or right behind it, like the shelf under a vase, to 1.
        And which texels are so free that others may take their light from them."""
        cycles, inside = self.scene.cycles, self.shining['solid']
        self.scene.world.light_settings.distance = 0.05
        cycles.samples, cycles.max_bounces, inside.default_value = 512, 1, 1.0
        for item in sum(self.lights.values(), []):
            item.hide_render = True
        self.sky.default_value = self.open.default_value = self.filled.default_value = 0.0
        near = self.measure(type='AO') * np.clip(1.5 - 3 * self.measure(type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT'}), 0, 1)
        inside.default_value = 0.0
        share = np.clip((near[..., 0] - 0.1) / 0.25, 0, 1)
        return share * share * (3 - 2 * share), near[..., 0] > 0.6

    def measure(self, **how):
        """Bakes onto the light sheet, first row at the top. Below zero means: nothing was measured here."""
        cycles = self.scene.cycles
        cycles.use_adaptive_sampling, cycles.use_denoising = False, False
        pixels = np.full(LIGHT_SIZE ** 2 * 4, -1, np.float32)
        self.target.pixels.foreach_set(pixels)
        bpy.ops.object.bake(margin=PADDING + 2, margin_type='EXTEND', use_clear=False, **how)
        self.target.pixels.foreach_get(pixels)
        return pixels.reshape(LIGHT_SIZE, LIGHT_SIZE, 4)[::-1, :, :3].astype(float)

    def shoot(self, part, samples):
        for name, items in self.lights.items():
            for item in items:
                item.hide_render = name != part
        filled = part == 'fill'
        self.outside.hide_render = filled
        self.open.default_value = self.filled.default_value = float(filled)
        self.sky.default_value = 1.0 if part == 'sky' else 0.0
        for stuff, (belongs, strength) in SHINING.items():
            self.shining[stuff].default_value = strength if belongs == part else 0.0
        cycles = self.scene.cycles
        cycles.samples = samples
        cycles.max_bounces = cycles.diffuse_bounces = 10
        cycles.transmission_bounces = cycles.transparent_max_bounces = 12
        # Right next to a light it is so bright that the few rays that end there would leave specks. Only the inside of the lamp shade
        # sends so much light into the room that more of it has to count.
        cycles.sample_clamp_indirect = 6 if part == 'lamp' else 2
        cycles.caustics_reflective = cycles.caustics_refractive = False
        light = self.measure(type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT'})
        return np.maximum(light, 0), light[..., 0] >= 0


def vivid(light, factor):
    """Moves colours away from their grey, or back with one over the factor. The grey is the one WebP keeps apart, too."""
    grey = light @ np.array([0.299, 0.587, 0.114])
    return np.clip(grey[..., None] + (light - grey[..., None]) * factor, 0, 1)


class Denoiser:
    """Intel's denoiser as Blender ships it, used on the light sheet itself. It is told where one pattern ends and the next begins."""

    def __init__(self, pieces):
        folder = Path(bpy.app.binary_path).parent
        found = [*folder.glob('**/*OpenImageDenoise.so*'), *folder.glob('**/OpenImageDenoise*.dll'),
                 *folder.parent.glob('**/libOpenImageDenoise*.dylib')]
        self.library = ctypes.CDLL(str(min(found)))
        pointer, text, size = ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t
        for name, result, takes in (
            ('oidnNewDevice', pointer, [ctypes.c_int]), ('oidnCommitDevice', None, [pointer]), ('oidnNewFilter', pointer, [pointer, text]),
            ('oidnSetSharedFilterImage', None, [pointer, text, pointer, ctypes.c_int, size, size, size, size, size]),
            ('oidnSetFilterBool', None, [pointer, text, ctypes.c_bool]), ('oidnCommitFilter', None, [pointer]), ('oidnExecuteFilter', None, [pointer]),
            ('oidnGetDeviceError', ctypes.c_int, [pointer, ctypes.POINTER(text)]), ('oidnReleaseFilter', None, [pointer]),
        ):
            function = getattr(self.library, name)
            function.restype, function.argtypes = result, takes
        self.device = self.library.oidnNewDevice(0)
        self.library.oidnCommitDevice(self.device)
        self.guide, self.number = np.zeros((LIGHT_SIZE, LIGHT_SIZE, 3)), np.zeros((LIGHT_SIZE, LIGHT_SIZE), int)
        random = dice('guide')
        for number, piece in enumerate(pieces, 1):
            self.guide[area(piece)], self.number[area(piece)] = random.uniform(0.1, 0.9, 3), number

    def clean(self, looks):
        """The mean of several short looks at the same light, each without its noise. Weak noise the denoiser takes for a pattern and keeps, and
        on a white cupboard that shows as specks. So it gets short looks with much noise, each mirrored in another way, and what it leaves
        in one is not in the next."""
        ways = np.s_[:, :], np.s_[::-1, :], np.s_[:, ::-1], np.s_[::-1, ::-1]
        return self.even(np.maximum(np.mean([self.look(light[way], self.guide[way])[way] for light, way in zip(looks, ways)], 0), 0))

    def even(self, light, share=0.04, reach=3):
        """Evens out what differs from its neighbours by only a few hundredths. The edge of a shadow differs by far more, so it stays."""
        level = np.log(np.maximum(light.mean(2), 1e-5))
        total, weights = np.zeros(light.shape), np.zeros(level.shape)
        for y, x in np.argwhere(np.ones((2 * reach + 1, 2 * reach + 1))) - reach:
            away = (y * y + x * x) / (reach * reach)
            if away > 1.2:
                continue
            near = lambda values: np.roll(values, (y, x), (0, 1))
            weight = np.exp(-((near(level) - level) / share) ** 2 / 2 - away) * (near(self.number) == self.number)
            total += near(light) * weight[..., None]
            weights += weight
        return total / weights[..., None]

    def look(self, light, guide):
        color, guide, result = np.ascontiguousarray(light, np.float32), np.ascontiguousarray(guide, np.float32), np.zeros(light.shape, np.float32)
        library = self.library
        task = library.oidnNewFilter(self.device, b'RT')
        for name, image in ((b'color', color), (b'albedo', guide), (b'output', result)):
            library.oidnSetSharedFilterImage(task, name, image.ctypes.data, 3, LIGHT_SIZE, LIGHT_SIZE, 0, 0, 0)
        library.oidnSetFilterBool(task, b'hdr', True)
        library.oidnCommitFilter(task)
        library.oidnExecuteFilter(task)
        message = ctypes.c_char_p()
        if library.oidnGetDeviceError(self.device, ctypes.byref(message)):
            raise RuntimeError(message.value.decode())
        library.oidnReleaseFilter(task)
        return result.astype(float)


def area(piece):
    """The texels of one pattern, with their margin."""
    x0, y0 = np.floor(piece.light.min(0) * LIGHT_SIZE).astype(int) - PADDING
    x1, y1 = np.ceil(piece.light.max(0) * LIGHT_SIZE).astype(int) + PADDING
    return slice(max(0, y0), y1), slice(max(0, x0), x1)


def fill_gaps(image, mask):
    """Fills what is not in the mask smoothly from around it. Between the patterns that keeps the file small."""
    height, width = mask.shape
    side = 2 ** math.ceil(math.log2(max(height, width)))
    image, mask = np.pad(image, ((0, side - height), (0, side - width), (0, 0))), np.pad(mask, ((0, side - height), (0, side - width)))
    levels = [(image * mask[..., None], mask.astype(float))]
    while levels[-1][1].shape[0] > 1:
        color, weight = levels[-1]
        half = lambda a: a.reshape(a.shape[0] // 2, 2, a.shape[1] // 2, 2, *a.shape[2:]).sum((1, 3))
        levels.append((half(color), half(weight)))
    filled = levels[-1][0] / np.maximum(levels[-1][1], 1e-9)[..., None]
    for color, weight in reversed(levels[:-1]):
        up = filled.repeat(2, 0).repeat(2, 1)
        for axis in (0, 1):
            here = np.arange(len(up))
            up = up / 2 + (up.take(np.maximum(here - 1, 0), axis) + up.take(np.minimum(here + 1, here[-1]), axis)) / 4
        known = np.minimum(weight, 1)[..., None]
        filled = color / np.maximum(weight, 1e-9)[..., None] * known + up * (1 - known)
    return filled[:height, :width]


# ---------------------------------------------------------------------------------------------- files


def write_picture(path, values, quality):
    """Writes numbers from 0 to 1 as they are; the first row is the top."""
    height, width = values.shape[:2]
    image = bpy.data.images.new(path.stem, width, height, alpha=False)
    image.colorspace_settings.name = 'Non-Color'
    flipped = np.dstack([values[::-1], np.ones((height, width))]).astype(np.float32)
    image.pixels.foreach_set(flipped.ravel())
    image.file_format = 'WEBP'
    image.filepath_raw = str(path)
    image.save(filepath=str(path), quality=quality)
    bpy.data.images.remove(image)
    back = bpy.data.images.load(str(path))
    back.colorspace_settings.name = 'Non-Color'
    pixels = np.empty(width * height * 4, np.float32)
    back.pixels.foreach_get(pixels)
    bpy.data.images.remove(back)
    return pixels.reshape(height, width, 4)[::-1, :, :3]


def camel(name):
    first, *rest = name.split('-')
    return first + ''.join(word.title() for word in rest)


def write_glb(path, room):
    """Plain glTF. Places are whole numbers of 1/4096 metre, so y = 0 stays exactly 0."""
    grid = 4096
    nodes, meshes, accessors, views, blob = [], [], [], [], bytearray()

    def view(data, stride=None, target=34962):
        while len(blob) % 4:
            blob.append(0)
        views.append({'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(data), 'target': target, **({'byteStride': stride} if stride else {})})
        blob.extend(data)
        return len(views) - 1

    def accessor(**fields):
        accessors.append(fields)
        return len(accessors) - 1

    def add(name, pieces, wall):
        if not pieces:
            return
        points = np.round(np.concatenate([p.points for p in pieces]) * grid).astype(np.int16)
        count = len(points)
        offsets = np.cumsum([0] + [len(p.points) for p in pieces[:-1]])
        faces = [p.faces + offset for p, offset in zip(pieces, offsets)]
        # Leaves are seen from both sides; the light on them is the same.
        faces += [(p.faces + offset)[:, ::-1] for p, offset in zip(pieces, offsets) if p.stuff in ('leaf', 'shade')]
        corners = np.concatenate(faces).astype(np.uint16 if count < 65536 else np.uint32)
        table = np.zeros(count, np.dtype([('point', '<i2', 4), ('surface', '<u2', 2), ('light', '<u2', 2), ('tint', 'u1', 4)]))
        table['point'][:, :3] = points
        table['surface'] = np.round(np.concatenate([p.surface for p in pieces]) * 65535)
        table['light'] = np.round(np.concatenate([p.light for p in pieces]) * 65535)
        tint = np.concatenate([p.tint for p in pieces])
        table['tint'][:, :3] = np.round(np.sqrt(tint[:, :3]) * 255)
        table['tint'][:, 3] = np.round(tint[:, 3] * 255)
        body = view(table.tobytes(), table.itemsize)
        of = lambda offset, kind, shape, **more: accessor(bufferView=body, byteOffset=offset, componentType=kind, count=count, type=shape, **more)
        attributes = {
            'POSITION': of(0, 5122, 'VEC3', min=points.min(0).tolist(), max=points.max(0).tolist()),
            'TEXCOORD_0': of(8, 5123, 'VEC2', normalized=True),
            'TEXCOORD_1': of(12, 5123, 'VEC2', normalized=True),
            'COLOR_0': of(16, 5121, 'VEC4', normalized=True),
        }
        whole = 5123 if corners.dtype == np.uint16 else 5125
        index = accessor(bufferView=view(corners.tobytes(), target=34963), componentType=whole, count=corners.size, type='SCALAR')
        meshes.append({'name': name, 'primitives': [{'attributes': attributes, 'indices': index}]})
        nodes.append({'name': name, 'mesh': len(meshes) - 1, 'scale': [1 / grid] * 3, **({'extras': {'wall': wall}} if wall else {})})
        print(f'  {name:16} {corners.size // 3:6} triangles {count:6} points')
        return corners.size // 3, count

    total = np.zeros(2, int)
    for name, pieces in room.groups.items():
        for label, chosen in ((name, [p for p in pieces if p.stuff != 'sheer']), (f'{name} sheer', [p for p in pieces if p.stuff == 'sheer'])):
            total += add(label, chosen, room.walls[name]) or (0, 0)
    while len(blob) % 4:
        blob.append(0)
    # What the page has to know about the room besides its shapes.
    plan = {
        'light': {camel(part): full for part, full in PARTS.items()}, 'vivid': VIVID,
        'walls': {'left': LEFT, 'right': RIGHT, 'back': BACK, 'front': FRONT, 'high': HIGH}, 'reveal': REVEAL,
        'windows': {'back': BACK_WINDOW, 'left': LEFT_WINDOW},
        'lamps': {'lamp': (LAMP[0], SHADE[0] + SHADE[1] / 2, LAMP[1]), 'pendant': (TABLE[0], PAPER[0], TABLE[1])},
        'floor': floor_plan(room),
    }
    text = json.dumps({
        'asset': {'version': '2.0', 'generator': 'build_apartment.py'},
        'extensionsUsed': ['KHR_mesh_quantization'], 'extensionsRequired': ['KHR_mesh_quantization'],
        'scene': 0, 'scenes': [{'nodes': list(range(len(nodes))), 'extras': plan}],
        'nodes': nodes, 'meshes': meshes, 'accessors': accessors, 'bufferViews': views, 'buffers': [{'byteLength': len(blob)}],
    }, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    head = struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(text) + 8 + len(blob))
    path.write_bytes(head + struct.pack('<II', len(text), 0x4E4F534A) + text + struct.pack('<II', len(blob), 0x004E4942) + blob)
    print(f'shapes: {total[0]} triangles, {total[1]} points, {len(nodes)} meshes, {path.stat().st_size / 1024:.0f} KB')


def main():
    began = time.time()
    out = OPTIONS.out
    out.mkdir(parents=True, exist_ok=True)
    surface = paint_surfaces()
    room = build_room()
    pack(room)
    if not OPTIONS.parts:
        write_picture(out / 'surface.webp', encoded(surface), 82)
        print(f'surface: {(out / "surface.webp").stat().st_size / 1024:.0f} KB')
        write_glb(out / 'apartment.glb', room)
    if not OPTIONS.no_light:
        studio = Studio(room, surface)
        if OPTIONS.blend:
            bpy.ops.wm.save_as_mainfile(filepath=str(OPTIONS.blend))
        denoiser = Denoiser(room.every())
        for part in OPTIONS.parts.split(',') if OPTIONS.parts else PARTS:
            start = time.time()
            looks = [studio.bake(part, (96 if OPTIONS.quick else OPTIONS.samples) // LOOKS, seed) for seed in range(LOOKS)]
            mask = looks[0][1]
            light = denoiser.clean([fill_gaps(light, mask) for light, _ in looks])
            if OPTIONS.keep:
                np.savez(OPTIONS.keep / f'{part}.npz', light=light.astype(np.float32), mask=mask)
            most = float(np.quantile(light[mask].max(1), 0.9985))
            stored = np.sqrt(np.clip(light / PARTS[part], 0, 1))
            path = out / f'light-{part}.webp'
            back = vivid(write_picture(path, fill_gaps(vivid(stored, VIVID), mask), 95), 1 / VIVID)
            wrong = np.abs(back - stored)[mask]
            print(f'light {part}: brightest {most:.3f} of {PARTS[part]}, mean {light[mask].mean():.4f}, {path.stat().st_size / 1024:.0f} KB, '
                  f'off by {wrong.mean() * 255:.2f} on average and {np.quantile(wrong, 0.999) * 255:.1f} at most, {time.time() - start:.0f} s')
    print(f'done in {time.time() - began:.0f} s')


main()
