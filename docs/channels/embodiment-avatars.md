# Bringing your own avatar

Any human-shaped avatar can be the body of a companion. This page says what the
stage makes of a file by itself, what an author can do to get more out of it, and
how to check the result. [Her body on a screen](embodiment.md) describes how the
finished files reach a screen.

To try one, open the Companion UI, go to **Settings → Appearance → 3D model** and
choose the file. It stays on that device.

## Which file

| You have | Use | You get |
| --- | --- | --- |
| A VRM 1.0 or 0.x | The file as it is | Everything on this page |
| A Unity project or a VRChat avatar | [UniVRM](https://github.com/vrm-c/UniVRM) → export as VRM | The same |
| A Mixamo, Ready Player Me, Unreal or Blender figure | A binary glTF, `.glb` | The same, with skeleton, face and springs found by [their names](#names-in-a-plain-glb) |
| An `.fbx`, `.unitypackage` or `.prefab` | Convert it first, in Unity or Blender | It cannot be opened directly |

A file holds everything it needs, with its textures inside as PNG, JPEG, WebP or AVIF.
Meshopt compression works; Draco and KTX2 do not. A file chosen on the device may
have 128 MiB, one that an operator installs 64 MiB.

Check that the licence of an avatar allows what you plan. Many forbid changing the
file or passing it on, and showing it to other people can count as that.

## What happens without any setup

- **She moves.** Motions are VRM animations and fit every body; her feet meet the floor.
- **She stays outside herself.** The stage measures the outside of her body and
  clothes. Arms, hands and fingers stop there, also where a motion made for another body
  would go through. A hand comes to rest on a thigh or on a skirt, soft parts
  give way to an arm, and hair that swings slides over her shoulders.
- **Loose cloth is simulated** when it hangs on spring bones, and so are soft parts.
  Where a device cannot do that in time, the spring bones of the file move them.
- **She can be touched** in the places listed in
  [the app's README](../../companion-ui/README.md#touching-her).

## The body

- **Skeleton.** The bones that VRM requires, and if possible `chest`, `upperChest`,
  `neck`, shoulders, toes, eyes and all fingers. Without finger bones her hands
  stay stiff; without eye bones she turns only her head to look at you.
- **Pose.** VRM files rest in a T-pose. A plain GLB may also rest in an A-pose, count in
  centimetres or face another way; it is straightened when it opens. It has to stand upright.
- **Size.** In metres, as tall as she shall be: in AR she stands on a real floor.
- **Skin under clothes.** Leave it in where cloth is loose, such as the thighs under a
  skirt. It is what the cloth falls on. Take it out under tight clothes.
- **Weights.** At most four bones for each vertex.

An installation can hold a second, lighter model for phones
([`deviceClass`](embodiment.md#her-avatar-files)).

## The face

In a VRM the presets `happy`, `angry`, `sad`, `relaxed`, `surprised`, `blink`, `aa`,
`ih`, `ou`, `ee` and `oh` are enough for every feeling; the stage derives the others from
them. An expression named like a feeling, for example `joy` or `embarrassment`, is used
in its place. The names are in
[`embodiment-action.ts`](../../src/shared/contracts/embodiment-action.ts).

If her eyes do not close fully, the file can say how far the blink has to go
([`psfnFace`](../../companion-ui/README.md#hands-cheeks-and-eyelids)).

## Springs, soft parts and clothes

Spring bones decide what swings, and the stage sorts them by where they hang:

| What it is | How it is recognised | What happens with it |
| --- | --- | --- |
| Soft parts | A chain on the trunk or an upper leg whose first bone is named after the part (`breast`, `bust`, `butt`, `belly`, `thigh` …), or a chain of one or two joints that carries skin | Tissue: sways, is pushed aside by an arm, gives way to a finger |
| A garment | A `cloth` material with at least 60 vertices on three or more spring chains, and whatever hangs on the same bones | Cloth: falls on her body, folds, and takes a hand |
| Hair | A `hair` material with at least 60 vertices on spring chains | Keeps its springs and slides over skin and clothes |
| Anything else, such as a ribbon, an earring or a cord | | Keeps its springs |

So for a skirt or a coat that hangs well:

1. Give it a material of its own. Cloth that hangs and cloth that fits tightly
   should not share one.
2. Hang it on a ring of spring chains, for example eight around a skirt.
3. Leave the waistband entirely to the hips. Cloth is as loose as the share of its
   weight on the spring bones, so let that grow towards the hem.
4. Give it an even mesh with squares a few centimetres wide. A finer one costs time, and a
   coarser one cannot fold.
5. Keep at least half a centimetre between it and the skin.

Hair roots belong to the head bone. Only what hangs on springs can give way to a shoulder.

### Names of materials

The stage draws skin, hair, cloth, metal, eyes, teeth and fur differently, and it has to know
which of them is body and which is garment. It reads that from the name of each material:

| Role | Words in the name |
| --- | --- |
| `cloth` | cloth, outfit, dress, skirt, shirt, tops, bottoms, shoe; also whatever fits nothing else |
| `teeth` | teeth, tooth, tongue, mouth |
| `eye` | eye, iris, pupil, cornea, sclera |
| `hair` | hair, brow, lash, eyeline, bangs, ponytail |
| `fur` | fur, fluff, tail |
| `skin` | skin, body, face, head, ear, nail |
| `metal` | metal, gold, silver, steel, chrome, buckle, zipper |

Common Japanese words work too. For an installed avatar, `materialRoles` in the
manifest says it outright. It replaces the guess as a whole, so list every material.

### Writing the physics yourself

A file can carry its own plan in the glTF extras `psfnPhysics`, and then nothing is
guessed. Use it for a garment without spring bones, or to tune the cloth:

```json
{ "psfnPhysics": {
  "schema": "psfn.physics/1",
  "garments": [{
    "material": "Skirt",
    "loose": [{ "bone": "hips", "from": 0, "to": 0.14 }],
    "settings": { "reach": 0.25, "fold": 0.000002 }
  }],
  "tissue": { "nodes": [41, 42] },
  "springs": [41, 42, 57]
} }
```

`loose` is either a place, in metres below a humanoid bone, or `{ "nodes": [57, 58] }`:
as loose as the cloth hangs on those nodes. `springs` lists the nodes whose spring bones
the simulation replaces. [The app's README](../../companion-ui/README.md#physics)
describes the rest, and `companion-ui/lab/add-physics.mjs` writes a plan into a copy of a file.

Ears and a tail that show her feelings need `psfnCompanion` in the extras, with
the schema `psfn.companion-motion/1`. `bones` gives the node of each part, such as
`{ "earLeft": { "node": 12 } }`, and `poses` its rotation for each feeling, such as
`{ "joy": { "earLeft": [0, 0, 0.1, 0.995] } }`.

## From Unity

1. Import [UniVRM](https://github.com/vrm-c/UniVRM) and set the model's rig to
   **Humanoid**. Check the bone mapping, fingers included.
2. Bring the avatar into the T-pose and export it as VRM.
3. Shaders do not travel. Change to MToon or a standard lit material before you export.
4. Map the blend shapes to the VRM expressions [above](#the-face).
5. PhysBone and DynamicBone do not travel either. Make VRM spring bones of them by hand or
   with an open-source converter such as
   [UniVRMExtensions](https://github.com/esperecyan/UniVRMExtensions), which writes VRM 0.x.

As a start for doing it by hand, this is how that converter calculates:

| VRM 0.x spring bone | From PhysBone | From DynamicBone |
| --- | --- | --- |
| `stiffness` | `pull` × 4 | `elasticity` ÷ 0.05 |
| `dragForce` | `spring` | `damping` ÷ 0.6 |
| `gravityPower` | `gravity` × 20 | length of `gravity` |

Keep the values within what the VRM inspector allows, and watch the result move.
Unity's Cloth component and Magica Cloth have no counterpart in VRM. Hang the
garment on spring chains, as above, and the stage simulates it.

## From Blender

Export as **glTF Binary** with skinning and shape keys, or as VRM with the
[VRM add-on](https://github.com/saturday06/VRM-Addon-for-Blender). Apply the scale
of the armature first. To convert an FBX file, import it into Blender and do the same.

### Names in a plain GLB

A GLB says nothing about what its bones are. The stage needs one `head` and, for the left
and the right, a `hand` (or `wrist`) and a `foot` (or `ankle`). It finds the limbs and the
spine between them by how the bones hang together, whatever they are called. Sides may be
written as `LeftHand`, `hand.L`, `hand_l` or `Bip01 L Hand`. Fingers are found by `thumb`,
`index`, `middle`, `ring`, `little` or `pinky`, toes by `toe` or `ball`, eyes by `eye`.

Faces work with the usual shape names of VRChat (`vrc.v_aa`), ARKit (`jawOpen`), VRoid,
Oculus (`viseme_aa`) and MMD. Bones swing when their names tell what they are: `breast`,
`butt` and `belly`; `tail` and `ear`; `hair`, `bangs`, `braid` and `ponytail`; `skirt`,
`dress`, `cape`, `coat`, `sleeve`, `ribbon`, `scarf` and the like.

A GLB in which a needed bone is missing opens as a figure that can only be looked at.

## What a device shows

With the picture quality on **Auto**, each device begins where it should and is then
measured. Arms, hands and hair are kept out of her body on all of them.

| | Cloth and soft parts | Light through skin and hair | Light of the room | Soft shadows, shaded creases |
| --- | --- | --- | --- | --- |
| Auto on a computer | yes | yes | yes | yes |
| Auto on a phone or tablet, with fewer than 4 cores, or in a small view | yes | yes | yes | no |
| Auto or High with at most 2 GB of memory, one core, or data saving on | no | no | no | no |
| **High** | yes | no | no | no |
| **Light** | no | no | no | no |
| **Ultra** | yes | yes | yes | yes |

On a device that falls behind, the picture loses points and costly light first, and the
simulation takes larger steps. If that is not enough, the clothes go back to their
spring bones. Nothing has to be set for it.

## Checking an avatar

The lab shows the stage without an agent or an account. Put the file into a folder with a
[`manifest.json`](embodiment.md#her-avatar-files) and run this in `companion-ui`:

```sh
AVATAR_FOLDER=/path/to/folder npm run lab
```

Open `http://127.0.0.1:18431/companion-ui/lab/index.html?model=<id>&shot=full&motion=<id>`.
Then measure how deep hands, arms and hair get into her, over all motions of the folder:

```sh
node lab/clipping.mjs /tmp/clipping.json <model id> all physics=on
```

It prints the deepest places with motion, time and bone.

| What you see | Usual reason |
| --- | --- |
| She opens, but does not move | A needed bone was not found. Export as VRM, or rename head, hands and feet |
| Cloth stays stiff | Fewer than three spring chains, or its material counts as something other than `cloth` |
| Hair goes through a shoulder | The lock hangs on the head bone alone. Give it a spring chain |
| Skin shows through a tight garment | The skin below it should be taken out |
| Cloth shines like metal or skin | The name of its material. Rename it or set `materialRoles` |
| The eyes stay open a little | `closed` in `psfnFace` |
