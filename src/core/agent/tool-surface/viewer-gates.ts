import type { SensitivityLevel } from '../../../system/trust/types.js';

/**
 * Viewer-gate decision for every canonical tool action (psfn-framework-o5wf5
 * sweep). Tools return companion-wide state formed in many conversations; each
 * action states how a lower-trust room is kept from reading another room's
 * material:
 *
 * - `sensitivity`: the records carry no source conversation, so the action is
 *   available only where the viewer's trust and room admit material of this
 *   sensitivity, and never in a companion DM (viewerAdmitsSensitivity).
 *   Enforced centrally by the tool runtime facade before the tool runs.
 * - `in_tool`: the tool filters by per-record provenance itself (the reason
 *   names the gate).
 * - `not_applicable`: the action returns no companion-wide conversation
 *   content (writes, catalog/config reads, per-conversation or content-free
 *   results, identity by design).
 *
 * The enumeration test fails when a canonical tool action has no decision.
 */
export type ToolViewerGateDecision =
  | { kind: 'sensitivity'; level: SensitivityLevel }
  | { kind: 'in_tool'; reason: string }
  | { kind: 'not_applicable'; reason: string };

/** Key for tools that expose no action parameter. */
export const TOOL_WITHOUT_ACTIONS = '*';

const PERSONAL: ToolViewerGateDecision = { kind: 'sensitivity', level: 'personal' };
const write = (what: string): ToolViewerGateDecision => ({
  kind: 'not_applicable',
  reason: `write (${what}); returns no other-conversation content`,
});
const na = (reason: string): ToolViewerGateDecision => ({ kind: 'not_applicable', reason });
const inTool = (reason: string): ToolViewerGateDecision => ({ kind: 'in_tool', reason });

const CATALOG = na('tool catalog and pin state; no conversation content');
const VISIBLE_WORKERS = inTool('the spawning conversation always sees its own workers; other conversations\' workers only where canViewerReadStoredSession admits that conversation (task-visibility)');
const VISIBLE_NOTES = inTool('journal note provenance; a note of another conversation only where canViewerReadStoredSession admits that conversation');

export const TOOL_VIEWER_GATE_DECISIONS: Readonly<Record<string, Readonly<Record<string, ToolViewerGateDecision>>>> = {
  tool_search: { [TOOL_WITHOUT_ACTIONS]: CATALOG },
  execute: {
    [TOOL_WITHOUT_ACTIONS]: inTool('invokes live viewer-gated canonical AgentTools inside the preserved AsyncLocalStorage request context'),
  },
  toolset: { list: CATALOG, suggest: CATALOG, describe: CATALOG, pin: CATALOG, unpin: CATALOG },
  response_control: { no_reply: na('turn control') },
  file_editor: {
    // The Personal Workspace holds material saved from many conversations.
    read: PERSONAL,
    write: write('workspace file'),
    edit: write('workspace file'),
  },
  shell: { exec: na('host execution, governed by capability tier') },
  web: { fetch: na('external web content'), search: na('external web content') },
  mcp: {
    catalog: na('connector catalog'),
    search: na('connector catalog'),
    inspect: na('connector catalog'),
    call: na('external connector call, governed by capability tier'),
    release: na('connector lifecycle'),
  },
  world: {
    perceive: na('shared world plane state'),
    list: na('shared world plane state'),
    control: write('world plane'),
    move: write('world plane'),
    act: write('world plane'),
  },
  analysis_workbench: {
    [TOOL_WITHOUT_ACTIONS]: inTool('sandbox session helpers use the request-context viewer gate (k0sr0); read_file refuses the journal; memory helpers use memory visibility; workspace files and human-DM memories stay out of companion DMs (2dkv1); schedule_list leaves out the tasks schedule list withholds (schedule-visibility)'),
  },
  orient: {
    append: write('core memory block of this conversation'),
    replace: write('core memory block of this conversation'),
    reorient: write('core memory block of this conversation'),
    values_list: PERSONAL,
    values_add: write('values journal'),
    values_update: write('values journal'),
  },
  concerns: {
    create: write('concern'),
    list: inTool('filterConcernsForViewer (trust x room sensitivity, contact scope)'),
    resolve: write('concern'),
    transition: write('concern'),
  },
  identity: {
    list_layers: na('companion prompt configuration (identity by design)'),
    get_layer: na('companion prompt configuration (identity by design)'),
    diff_layer: na('companion prompt configuration (identity by design)'),
    history: na('companion prompt configuration (identity by design)'),
    update_layer: write('prompt layer'),
    rollback_layer: write('prompt layer'),
    toggle_layer: write('prompt layer'),
    update_persona: write('persona'),
    commit_stage: write('persona'),
    cancel_stage: write('persona'),
  },
  memory: {
    write: write('memory'),
    search: inTool('partitionVisibleMemories (retrieval access decision) with withheld note'),
    episode_search: inTool('isEpisodeVisibleForTurn with withheld count'),
    get: inTool('episode visibility and session reader gate'),
    shared_background: inTool('shared background visibility policy'),
    census: inTool('partitionVisibleMemories; counts only'),
    exists: inTool('partitionVisibleMemories; no text'),
    timeline: inTool('isEpisodeVisibleForTurn with withheld count'),
    import: write('memory'),
    patch: write('memory'),
    redact: write('memory'),
    delete: write('memory'),
    restore: write('memory'),
  },
  automata_bus: {
    brief: na('bound to one worker run'),
    search: na('bound to one worker run'),
    append: na('bound to one worker run'),
    correct: na('bound to one worker run'),
    handoff: na('bound to one worker run'),
    runs: na('bound to one worker run'),
    inspect: na('bound to one worker run'),
  },
  scratchpad: {
    list: inTool('scratchpad provenance (conversation / companion_global / unknown primary-only)'),
    add: inTool('records the writing conversation'),
    replace: inTool('only notes visible to this conversation'),
    append: inTool('only notes visible to this conversation'),
    remove: inTool('only notes visible to this conversation'),
  },
  contact: {
    // Contact records hold notes, trust and identities about people met in
    // other conversations; fleet siblings are the companion's own peers.
    list: inTool('human contacts only where personal material is admitted; fleet sibling companions (name, ids, ICP availability) always (contact-viewer-access)'),
    search: inTool('human contacts only where personal material is admitted; fleet sibling companions (name, ids, ICP availability) always (contact-viewer-access)'),
    lookup: inTool('human contacts only where personal material is admitted; fleet sibling companions (name, ids, ICP availability) always (contact-viewer-access)'),
    note: write('contact'),
    set_trust: write('contact'),
    propose_trust: write('contact'),
    set_relationship: write('contact'),
    propose_relationship: write('contact'),
    link_identity: write('contact'),
    set_channel_privacy: write('contact'),
    set_machine_intelligence: write('contact'),
    block: write('contact'),
    unblock: write('contact'),
  },
  session: {
    list: inTool('gateSessionSummariesForViewer'),
    new: na('starts a new session'),
    resume: inTool('canViewerReadSessionChannel; only a session that follows the active context'),
    search: inTool('canViewerReadTranscriptEntry with gatedOutCount'),
    grep: inTool('canViewerReadTranscriptEntry with gatedOutCount'),
    wake_return: inTool('canViewerReadStoredSession before writing'),
    start_focus: inTool('canViewerReadStoredSession for an explicit channel'),
    complete_focus: inTool('canViewerReadStoredSession for an explicit channel'),
  },
  self_status: {
    capabilities: na('capability grant'),
    snapshot: inTool('gateSessionSummariesForViewer for recent sessions'),
    diagnose: na('redacted runtime diagnostics'),
    logs: na('redacted runtime diagnostics'),
    conformance: na('tool conformance report'),
    availability_read: na('availability state'),
    availability_publish: write('availability'),
    availability_clear: write('availability'),
    availability_list_peers: na('sibling availability, no content'),
    reasoning_read: na('own reasoning effort, no content'),
    reasoning_set: write('own reasoning effort'),
    reasoning_clear: write('own reasoning effort'),
  },
  system: { read: na('system status'), restart: write('system'), rebuild: write('system') },
  skill: {
    list: na('companion-authored procedures (content-safety admitted)'),
    view: na('companion-authored procedures (content-safety admitted)'),
    stats: na('usage counts'),
    create: write('skill'),
    update: write('skill'),
    history: na('companion-authored procedures (content-safety admitted)'),
    rollback: write('skill'),
  },
  wiki: {
    // The personal wiki and world notes are companion-wide and carry material
    // from many conversations.
    list: PERSONAL,
    read: PERSONAL,
    search: PERSONAL,
    semantic_search: PERSONAL,
    write: write('wiki'),
    import: write('wiki'),
    propose_shared_world: write('shared world proposal'),
    world_notes_read: PERSONAL,
    world_note: write('world note'),
  },
  projects: {
    // Personal wishes, projects, and wardrobe looks are companion-wide.
    wish_list: PERSONAL,
    wish_read: PERSONAL,
    wish_create: write('wish'),
    project_list: PERSONAL,
    project_read: PERSONAL,
    project_create: write('project'),
    project_update: write('project'),
    project_add_artifact: write('project'),
    project_share: write('project'),
    wardrobe_list: PERSONAL,
    wardrobe_read: PERSONAL,
    wardrobe_save: write('wardrobe'),
    wardrobe_revise: write('wardrobe'),
  },
  schedule: {
    list: inTool('follow-ups and reminders only where canViewerReadStoredSession admits their conversation; planned prompts and reflection templates, whose names the companion chose, as items of an internal channel (schedule-visibility)'),
    calendar_list: inTool('only private primary contact dates in the verified conversation'),
    calendar_create: inTool('source and audience derived from the verified primary turn'),
    calendar_update: inTool('same private audience and expected entry revision'),
    create_follow_up: inTool('refuses a target conversation the viewer cannot read'),
    activate_follow_up: inTool('only follow-ups visible to this conversation'),
    create_reminder: inTool('refuses a target conversation the viewer cannot read'),
    trigger_reminder: inTool('only reminders visible to this conversation'),
    list_templates: inTool('templates as items of an internal channel, like schedule list (schedule-visibility)'),
    update_template: write('reflection template'),
    run_template: write('reflection run'),
    schedule_prompt: write('scheduled prompt'),
  },
  north_star: {
    list: na('companion goals (identity; also in every turn\'s static prefix by design)'),
    create: write('north star'),
    update: write('north star'),
    delete: write('north star'),
    reorder: write('north star'),
  },
  notify: {
    brief: write('notification'),
    send: write('notification'),
    initiate_companion: write('notification'),
    send_companion: write('notification'),
    list_dyads: na('owned dyad authorization metadata only; no conversation content'),
    dyad_lifecycle: write('dyad lifecycle'),
    relay: write('human relay'),
    consider: write('notification'),
    approval_request: write('approval request'),
    clarify: write('clarification'),
    outreach_send: write('outreach'),
    outreach_later: write('outreach'),
  },
  generate_image: { generate: write('image'), edit: write('image'), analyze: na('analyzes a provided image') },
  selfie_create: { [TOOL_WITHOUT_ACTIONS]: write('image') },
  embody: {
    [TOOL_WITHOUT_ACTIONS]: na('write (her own body); counts the connected screens of everybody who may see her, and says nothing else about them'),
  },
  publication: {
    submit: write('publication'),
    revise: write('publication'),
    status: na('publication status of this companion'),
  },
  subagent: {
    spawn: inTool('the worker runs at no more than the spawning viewer and answers to its conversation (viewer-ceiling)'),
    message: VISIBLE_WORKERS,
    wait: VISIBLE_WORKERS,
    cancel: VISIBLE_WORKERS,
    status: VISIBLE_WORKERS,
    discover: VISIBLE_WORKERS,
    inspect: VISIBLE_WORKERS,
  },
  journal: {
    list: VISIBLE_NOTES,
    read: VISIBLE_NOTES,
    write: inTool('stamps provenance; refuses notes the viewer cannot read'),
    append: inTool('stamps provenance; refuses notes the viewer cannot read'),
    search: VISIBLE_NOTES,
  },
};

/** The decision for one call, or undefined when the tool/action has none. */
export function resolveToolViewerGateDecision(
  toolName: string,
  action: string | undefined,
): ToolViewerGateDecision | undefined {
  const decisions = TOOL_VIEWER_GATE_DECISIONS[toolName];
  if (!decisions) return undefined;
  if (Object.prototype.hasOwnProperty.call(decisions, TOOL_WITHOUT_ACTIONS)) {
    return decisions[TOOL_WITHOUT_ACTIONS];
  }
  if (action === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(decisions, action) ? decisions[action] : undefined;
}
