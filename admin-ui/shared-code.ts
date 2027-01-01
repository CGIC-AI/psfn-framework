/** The companion's stage and browser client: the PWA's own files, imported by path. */
export const alias = {
  $lib: 'src/lib',
  $companion: '../companion-ui/src/lib',
};

/** Shared files must find these in the Garden's packages, never in the PWA's. */
export const dedupe = ['three', '@pixiv/three-vrm', '@pixiv/three-vrm-animation', '@dimforge/rapier3d-compat'];
