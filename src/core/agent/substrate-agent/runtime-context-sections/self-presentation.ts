// ── Self-presentation section producer (E2.6) ──
// The skills index body, the appearance context body, the self-image tool
// flag, and whether her body is on the person's screen: what the companion can present about itself this turn. Tool state is
// a declared input; appearance is projected from the session template
// variables.

import { unwrapPromptSectionBody } from './section-format.js';

export function resolveAppearanceContextFromTemplateVariables(
  templateVariables?: Record<string, string>,
): string {
  const promptVariables = templateVariables ?? {};
  return (
    promptVariables['character.visual_description']
    || promptVariables.extensions_visual_description
    || promptVariables.visual_description
    || ''
  ).trim();
}

export function buildSelfPresentationPromptVariables(input: {
  internalTurn: boolean;
  templateVariables?: Record<string, string>;
  skillsContext?: string;
  coreToolNames: ReadonlySet<string>;
  extendedToolNames: ReadonlySet<string>;
  seen: boolean;
}): Record<string, string> {
  const isActive = (tool: string): boolean => input.coreToolNames.has(tool) || input.extendedToolNames.has(tool);
  const appearanceContextBody = input.internalTurn
    ? ''
    : resolveAppearanceContextFromTemplateVariables(input.templateVariables);
  return {
    runtime_skills_index_body: unwrapPromptSectionBody(input.skillsContext),
    runtime_appearance_context_body: appearanceContextBody,
    runtime_self_image_tool_active: String(isActive('selfie_create')),
    // Without the tool she could only be told about a body she cannot move.
    runtime_body_seen: String(input.seen && isActive('embody')),
  };
}
