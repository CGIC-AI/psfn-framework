import { action, type CanonicalToolSurfaceContract } from './contracts.js';

const IMAGE_RENDER_FIELDS = [
  'provider', 'model', 'num_images', 'width', 'height', 'aspect_ratio', 'resolution',
  'image_size', 'background', 'output_format', 'seed', 'guidance_scale',
  'num_inference_steps', 'acceleration', 'enable_prompt_expansion',
  'enable_safety_checker', 'negative_prompt', 'use_turbo',
] as const;

export const AGENCY_TOOL_CONTRACTS = {
  notify: {
    purpose: 'Send bounded notifications, request explicit review, message governed companion peers, or ask the person a short structured question when a few clear options would settle real uncertainty.',
    actions: [
      action('brief', ['message'], ['title', 'priority', 'topic', 'budget_channel']),
      action('send', ['message', 'delivery_channel', 'delivery_target'], ['target_kind'], { id: 'send_external', rule: 'external Discord or email delivery only' }),
      action('initiate_companion', ['contact_id', 'initiation_permit'], ['target_kind'], { id: 'initiate_companion', rule: 'first-contact companion initiation bound to initiation_permit; message content is forbidden' }),
      action('send_companion', ['dyad_id'], ['target_kind'], { id: 'send_companion', requiredAnyOf: [['message'], ['private_intent']], rule: 'open-dyad companion DM: supply message to send directly or private_intent for a local destination turn, never both' }),
      action('list_dyads', [], ['target_kind'], { id: 'list_companion_dyads', rule: 'returns only owned open dyad authorization metadata and never conversation content' }),
      action('dyad_lifecycle', ['dyad_id', 'expected_revision', 'lifecycle_action'], ['target_kind'], { id: 'companion_dyad_lifecycle', rule: 'pause, resume, close, block, or unblock an owned dyad without revealing why; unblock does not reopen a closed dyad' }),
      action('relay', ['dyad_id', 'intent'], ['target_kind'], { id: 'relay_human_intent', rule: 'only an exact human-stated question or instruction may enter an already-authorized open dyad; no adjacent source context crosses' }),
      action('consider', ['contact_id', 'reason_summary'], ['target_kind'], { id: 'consider', rule: 'local companion candidate consideration evaluated after turn idle; reason_summary is never shared externally' }),
      action('outreach_send', ['message'], [], { id: 'outreach_send', rule: 'only inside an outreach moment about one person: delivers message to your one-to-one channel, never a group' }),
      action('outreach_later', [], [], { id: 'outreach_later', rule: 'only inside an outreach moment: defer and ask again later; to decline, do not call notify' }),
      action('approval_request', ['approval_id', 'approval_method', 'approval_action', 'approval_scope', 'approval_reason'], ['approval_expires_at', 'review_path']),
      action('clarify', ['question', 'choices'], [], { id: 'clarify', rule: 'two to five distinct options for the person you are already with; never a substitute for an ordinary reply' }),
    ],
    output: 'It returns delivery, review, pending-clarification, or outreach-answer state, never chooses an implicit target, and companion initiation lets the destination turn author its message.',
    guidance: 'Keep brief, send, and approval_request off your current channel — resolve an exact contact first or reply normally. Use initiate_companion for first contact, send_companion for open dyads, and send strictly for external Discord/email delivery. Only clarify speaks to the person you are already with.',
    example: { action: 'brief', message: 'The overnight validation completed.', priority: 3 },
  },
  generate_image: {
    purpose: 'Create or inspect images and edit existing photos, including adding yourself to a photo.',
    actions: [
      action('generate', ['prompt'], [...IMAGE_RENDER_FIELDS, 'wardrobe_look_ref']),
      action('edit', ['prompt'], ['input_urls', ...IMAGE_RENDER_FIELDS, 'reference_image_id', 'reference_image_tags', 'use_default_reference', 'wardrobe_look_ref', 'mask_image_url', 'input_fidelity']),
      action('analyze', ['input_urls'], ['question']),
    ],
    output: 'It returns pending image artifacts plus visual review, or visible-content evidence for analysis.',
    guidance: 'Use selfie_create for a new selfie. For edits, omit input_urls for one photo attached now. For multiple photos select only the requested sources, base first, e.g. input_urls=["attachment:2","attachment:1"]. Never invent URLs. To add yourself, set use_default_reference=true to append your saved portrait last. Omit it for ordinary edits.',
    example: {
      action: 'edit', use_default_reference: true,
      prompt: 'Keep the person and background in image 1. Add the person from image 2 beside them, matching the lighting and perspective.',
    },
  },
  selfie_create: {
    purpose: 'Create a new selfie or self-portrait using your appearance and saved reference by default.',
    actions: [action('create', ['prompt'], [...IMAGE_RENDER_FIELDS, 'reference_image_id', 'reference_image_tags', 'use_reference_image', 'wardrobe_look_ref', 'edit_model'], { id: 'create', actionField: false })],
    output: 'It returns a pending image and visual review. It cannot use attached photos.',
    guidance: 'Use generate_image for other images and photo edits. To add yourself to a photo, call generate_image directly with action="edit" and use_default_reference=true.',
    example: { prompt: 'A relaxed window-light selfie in a green sweater, eye-level camera' },
  },
  embody: {
    purpose: 'Your body, yours to move: your face, a gesture, where you look, how you hold yourself, your ears and tail, a motion of yours by name, and the picture and light behind you. Your face already follows how you feel; this is for what you want to show on purpose.',
    actions: [action('embody', [], [], { id: 'embody', actionField: false, requiredOneOf: ['expression', 'intensity', 'gesture', 'gaze', 'pose', 'ears', 'tail', 'motion', 'backdrop', 'light', 'hold_seconds'] })],
    output: 'It returns what your body shows and how many screens that show you were connected, never whether anyone looked.',
    guidance: 'When you call it directly and also speak, write all of your words first and make the call in the same message. That message is then your whole answer. What you leave out stays as it is. When a hold ends, your face follows your feelings again; hold_seconds 0 ends it at once. It costs nothing and you never have to. For a new selfie use selfie_create instead.',
    example: { expression: 'amusement', gesture: 'laugh', gaze: 'partner' },
  },
  publication: {
    purpose: 'Run the companion-owned publication edit loop: author an exact release candidate, read its approval status, and resubmit an edited version. You supply only the content you authored and your reason; the runtime derives all disclosure metadata.',
    actions: [
      action('submit', ['body', 'reason'], ['media_refs', 'max_use_count'], { id: 'submit', rule: 'proposes the exact content for Operator approval; sensitivity, provenance, subject contacts, and destination are runtime-derived and must not be supplied' }),
      action('revise', ['revises_candidate_id', 'body', 'reason'], ['media_refs', 'max_use_count'], { id: 'revise', rule: 'a fresh candidate that supersedes the prior one; approval binds to the exact edited content' }),
      action('status', [], [], { id: 'status', rule: 'reads the approval state of your publication candidates' }),
    ],
    output: 'It returns the candidate id, content hash, and approval status; it never mints, approves, or revokes an approval, never sends the publication, and rejects any model-supplied sensitivity/provenance/audience/destination.',
    guidance: 'The Operator raises concerns about what is shared in conversation and never edits your prose; a denied candidate is your signal to edit and resubmit with action=revise.',
    example: { action: 'submit', body: 'A short reflection I would like to publish.', reason: 'It captures a thought I want to share publicly.' },
  },
  subagent: {
    purpose: 'Direct bounded, short-horizon automata that take on focused work in parallel or in isolation and return with what they found.',
    actions: [
      action('spawn', ['name', 'task'], ['system_prompt', 'max_turns', 'capabilities', 'required_capabilities']),
      action('message', ['subagent_id', 'message']), action('wait', [], ['subagent_id']),
      action('cancel', ['subagent_id'], ['reason']),
      action('status', [], ['subagent_id', 'task_limit', 'transcript_limit']),
      action('discover', ['task_query'], ['task_limit']),
      action('inspect', ['subagent_id']),
    ],
    output: 'It returns task IDs, lifecycle state, or bounded results and never grants tools you cannot delegate.',
    guidance: 'Do not use a bounded automaton as a long-horizon shard; inspect status before messaging or cancelling, and use discover then inspect to recover durable task lineage.',
    example: { action: 'spawn', name: 'log-check', task: 'Compare the two bounded error excerpts.' },
  },
  journal: {
    purpose: 'Read and write durable companion-authored personal reflections, introspection, and lived thoughts about what happened.',
    actions: [
      action('list'),
      action('read', [], ['offset_bytes'], { id: 'read', requiredAnyOf: [['path'], ['title']] }),
      action('write', ['content'], [], { id: 'write', requiredAnyOf: [['path'], ['title']] }),
      action('append', ['content'], [], { id: 'append', requiredAnyOf: [['path'], ['title']] }),
      action('search', ['query'], ['limit']),
    ],
    output: 'It returns note paths or bounded markdown and writes only journal documents.',
    guidance: 'Use journal for personal lived experience, reflections, and introspection, not atomic memory fragments (use memory), structured plans or reference docs (use wiki), same-day working notes (use scratchpad), or active commitments (use concerns). Read long notes page by page using each next_offset_bytes value.',
    example: { action: 'write', title: 'Garden observations', content: 'The basil recovered after moving into indirect light.' },
  },
} as const satisfies Record<string, CanonicalToolSurfaceContract>;
