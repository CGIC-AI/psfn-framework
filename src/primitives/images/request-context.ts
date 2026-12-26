import { AsyncLocalStorage } from 'node:async_hooks';

export interface CurrentTurnVisionReviewContext {
  imageUrls: string[];
  question: string;
  summary: string;
}

export interface VisionToolRequestContext {
  userMessageText: string;
  imageAttachmentUrls: string[];
  /** Private inputs for this turn only. Never include in tool arguments or results. */
  editSources?: readonly string[];
  currentTurnVisionReview?: CurrentTurnVisionReviewContext;
  appearanceContext?: string;
}

const visionToolRequestContextStorage = new AsyncLocalStorage<VisionToolRequestContext>();

export function runWithVisionToolRequestContext<T>(
  context: VisionToolRequestContext,
  fn: () => Promise<T>,
): Promise<T> {
  return visionToolRequestContextStorage.run({
    userMessageText: context.userMessageText,
    imageAttachmentUrls: [...context.imageAttachmentUrls],
    ...(context.editSources ? { editSources: [...context.editSources] } : {}),
    ...(context.currentTurnVisionReview
      ? {
        currentTurnVisionReview: {
          imageUrls: [...context.currentTurnVisionReview.imageUrls],
          question: context.currentTurnVisionReview.question,
          summary: context.currentTurnVisionReview.summary,
        },
      }
      : {}),
    ...(context.appearanceContext !== undefined
      ? { appearanceContext: context.appearanceContext }
      : {}),
  }, fn);
}

export function getVisionToolRequestContext(): VisionToolRequestContext | undefined {
  return visionToolRequestContextStorage.getStore();
}

/** Resolve attachment handles here, after tool tracing and before provider dispatch. */
export function resolveEditInputs(requested: readonly string[] | undefined): { urls: string[]; attached: boolean } | string {
  const context = getVisionToolRequestContext();
  const sources = context?.editSources ?? [];
  if (requested === undefined && sources.length === 1) return { urls: [...sources], attached: true };
  if (requested === undefined && sources.length > 1) {
    return 'Multiple photos attached. Select only the requested photos with input_urls, e.g. ["attachment:2"] for the second.';
  }
  const urls: string[] = [];
  let attached = false;
  for (const value of requested ?? []) {
    const url = value.trim();
    if (url.startsWith('attachment:')) {
      const index = /^attachment:([1-9]\d*)$/u.exec(url)?.[1];
      const source = index && sources[Number(index) - 1];
      if (!source) return 'Photo unavailable. Use attachment:1 for the first image in this message, or ask for it again.';
      urls.push(source);
      attached = true;
    } else {
      if (!url || url.startsWith('inline:')) return 'Use attachment:1 for the first photo in this message.';
      if (context?.imageAttachmentUrls.length && !sources.includes(url)
        && (context.imageAttachmentUrls.includes(url) || !context.userMessageText.includes(url))) {
        return 'Use an available attachment from this message or a URL the participant supplied here.';
      }
      urls.push(url);
      if (sources.includes(url)) attached = true;
    }
  }
  if (urls.length > 4) return 'An edit accepts up to four source images.';
  if (!urls.length) {
    return 'Missing required field "input_urls" for generate_image action="edit" without an available photo. Ask for the source photo with the edit request or supply its URL.';
  }
  return { urls, attached };
}
