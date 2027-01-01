/** What can be taken hold of. Hands and feet are meant at the wrist and the ankle. */
export const EFFECTORS = ['leftHand', 'rightHand', 'leftFoot', 'rightFoot', 'hips', 'head'] as const;
export type Effector = typeof EFFECTORS[number];
