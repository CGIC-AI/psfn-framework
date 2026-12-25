/** This companion cannot be heard: neither her own voice nor a shared one is set. */
export class CompanionWithoutVoiceError extends Error {
  constructor(companionId: string) {
    super(`No voice is set for companion ${companionId}, neither her own nor a shared one`);
    this.name = 'CompanionWithoutVoiceError';
  }
}
