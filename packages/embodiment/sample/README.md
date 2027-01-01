# The sample figure

An original, fully clothed character that may be passed on with the engine, thirteen motions and
two garments for her, and a second figure that lacks a few things. All of it is made by the
scripts in this folder: no model, texture or recording of anybody else went into it.

```sh
node make-figure.mjs            # writes both figures, motions, clothes and what describes them here
node make-figure.mjs /tmp/out   # or somewhere else
node --test make-figure.test.mjs
```

It needs Node.js 22.2 or later and nothing else, takes a few seconds and writes the same bytes
every time. Another version of Node.js may compress the pictures inside differently.

**Licence.** The figure, the motions and the scripts are licensed like the rest of this repository, under the
[AGPL-3.0](https://github.com/CGIC-AI/psfn-framework/blob/main/LICENSE). The metadata of the VRM names that licence and lets everyone use, change and pass on the
figure, also commercially, with credit to "PSFN contributors".

## What each part shows

| Part | What to look at |
| --- | --- |
| Head | One skin with openings for eyes and mouth. Five feelings, five vowels, and lids that close entirely |
| Eyes | Turned by bones. The white reaches far around, so she can look well to the side |
| Brass clips, striped cuff | Both on her left. In a mirrored picture or motion they are on the wrong side |
| Hair | Ten long locks on springs, which slide over her shoulders; the fringe is fixed |
| Jumper | One surface from wrist to wrist, for elbows and shoulders. Bands on a picture follow the distance from the neck |
| Skirt | Twelve spring chains, an even mesh, a waistband that belongs to the hips. The stage simulates it as cloth |
| Tights | The legs the skirt falls on. Their role is `skin`, because that is what cloth rests on |
| Boots | Flat soles at height 0 |
| Sliders | `build` and `shoulders` are shape keys of her clothes and of every garment, from -1 to 1 |
| Jacket, dungarees | Worn over what she always wears. They hide only what lies well below them |
| Motions | Feet are goals: they stay where they stand while the hips move |

## Her package

`avatar.json` lists every file of her with its SHA-256, and names her skeleton, `psfnSample`. Each file in `sidecars/`
describes one subject: materials, sliders and what clothes may hide (`body`), what swings and how far that may be tuned
(`physics`), feelings (`expressions`), clothes and ready-made looks (`outfits`), clips (`animations`), habits (`behavior`),
and where she sees, hears and feels a touch (`senses`).

`sparse/` holds the second figure: shorter arms, no bones in the eyes, no mouth shapes. The jacket does not fit her, and an
engine has to notice that.

```sh
node ../tools/lint-avatar.mjs . sparse          # says what is wrong with a package, or what a figure does without
node ../tools/fit-matrix.mjs /tmp/fit           # all clothes in every pose and size: pictures and how deep they lie
```

## Where things are

`figure/garments.mjs` cuts the clothes, `shapes.mjs` holds the sliders and `avatar.mjs` describes the packages.
`figure/skeleton.mjs` holds the bones and who carries what. `field.mjs` melts soft shapes together and lays a mesh
over them. `head.mjs`, `hair.mjs`, `hands.mjs` and `clothes.mjs` build the parts, `model.mjs` joins them into a VRM.
`face-shapes.mjs` lists the expressions as numbers. `motions.mjs` tells each motion in a few poses, and `pose.mjs`
turns a pose into rotations.

`manifest.json` lists the model, the role of every material and the motions. It is shorter than the
[manifest of an installed avatar](https://github.com/CGIC-AI/psfn-framework/blob/main/docs/channels/embodiment.md#her-avatar-files), which also has sizes and hashes.
