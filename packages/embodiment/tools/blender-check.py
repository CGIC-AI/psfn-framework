"""Checks a figure inside Blender before it is exported as VRM 1.0, by the same rules as lint-avatar.mjs has for the file.

    blender --background figure.blend --python tools/blender-check.py

Or open it in the text editor of Blender and run it there; then it says what it found in the system console. Nothing in
the scene is changed. In the background it ends with 1 when something is wrong. Names of her bones and her metadata come from the
VRM add-on for Blender; without it those two checks are left out, and the script says so.
"""
import sys

import bpy

#: What a phone is given to draw, as PHONE in rules.mjs: triangles with everything she wears, and points on a side of a picture.
TRIANGLES = 35_000
SIDE = 2_048
#: Bones that a point may hang on, and how far from the ground her soles may be, in metres.
BONES = 4
GROUND = 0.01


def drawn():
    """Every mesh that is exported, with what its modifiers make of it, and the armature it hangs on."""
    graph = bpy.context.evaluated_depsgraph_get()
    for item in bpy.context.scene.objects:
        if item.type == 'MESH' and not item.hide_render:
            armature = next((one.object for one in item.modifiers if one.type == 'ARMATURE' and one.object), None)
            yield item, item.evaluated_get(graph), armature


def straight(item):
    _, turn, size = item.matrix_world.decompose()
    return abs(turn.w) > 0.9999 and all(abs(value - 1) < 0.001 for value in size)


def about_points(item, armature):
    """Points on no bone, and points on more than an engine can use."""
    deforming = {group.index for group in item.vertex_groups if group.name in armature.data.bones and armature.data.bones[group.name].use_deform}
    counts = [sum(one.group in deforming and one.weight > 0 for one in point.groups) for point in item.data.vertices]
    if loose := sum(count == 0 for count in counts):
        yield f'"{item.name}" has {loose} points that hang on no bone'
    if many := sum(count > BONES for count in counts):
        yield f'"{item.name}" has {many} points that hang on more than {BONES} bones. Limit the total and normalise'


def about_meshes(meshes):
    triangles, lowest, sides = 0, float('inf'), set()
    for item, made, armature in meshes:
        if not straight(item):
            yield f'"{item.name}" is turned or scaled. Apply rotation and scale before you bind it'
        if armature:
            yield from about_points(item, armature)
        mesh = made.to_mesh()
        mesh.calc_loop_triangles()
        triangles += len(mesh.loop_triangles)
        lowest = min([lowest, *((made.matrix_world @ point.co).z for point in mesh.vertices)])
        made.to_mesh_clear()
        for slot in item.material_slots:
            if slot.material and slot.material.use_nodes:
                sides |= {(node.image.name, max(node.image.size)) for node in slot.material.node_tree.nodes if node.type == 'TEX_IMAGE' and node.image}
    print(f'{triangles} triangles with everything that is shown')
    if triangles > TRIANGLES:
        yield f'{triangles} triangles are more than the {TRIANGLES} that a phone is given'
    for name, side in sorted(sides):
        if side > SIDE:
            yield f'the picture "{name}" has {side} points on a side, more than the {SIDE} that a phone is given'
    if lowest != float('inf') and abs(lowest) > GROUND:
        yield f'her soles are {round(lowest * 1000)} mm above the ground'


def about_bones(armature, human):
    """In Blender she looks along -Y, with her left at +X. An armature that is bound keeps its T-pose in its rest position."""
    def place(name):
        named = getattr(getattr(human, name, None), 'node', None)
        bone = armature.data.bones.get(named.bone_name) if named else None
        return armature.matrix_world @ bone.head_local if bone else None

    shoulder, left, right = place('left_upper_arm'), place('left_hand'), place('right_hand')
    if left and right and left.x <= right.x:
        yield 'her left hand is on her right. She has to look along -Y, with her left at +X'
    if shoulder and left and abs(left.z - shoulder.z) > 0.35 * abs(left.x - shoulder.x):
        yield 'her arms are not spread. Make the T-pose her rest pose'


def about_words(meta):
    if not meta.vrm_name:
        yield 'the metadata names no "name"'
    if not any(author.value for author in meta.authors):
        yield 'the metadata names no "authors"'


def problems():
    meshes = list(drawn())
    if not meshes:
        yield 'there is nothing to export'
        return
    yield from about_meshes(meshes)
    armatures = list(dict.fromkeys(armature for _, _, armature in meshes if armature))
    if len(armatures) != 1:
        yield f'her meshes hang on {len(armatures)} armatures instead of one'
        return
    [armature] = armatures
    if not straight(armature):
        yield f'"{armature.name}" is turned or scaled. Apply rotation and scale'
    about = getattr(getattr(armature.data, 'vrm_addon_extension', None), 'vrm1', None)
    if about is None:
        print('Without the VRM add-on nobody can tell which bone is which, so her pose, her side and her metadata are not checked.')
        return
    yield from about_bones(armature, about.humanoid.human_bones)
    yield from about_words(about.meta)


found = list(problems())
for one in found:
    print(f'!!  {one}')
print('ok' if not found else f'{len(found)} things to put right')
if bpy.app.background:
    sys.exit(1 if found else 0)
