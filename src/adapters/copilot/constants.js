// Values captured from the Copilot web apps' own browser traffic (ported from the Copilot proxy).
// Copilot may change any of them without notice; when that happens, requests fail here first.

export const CHATHUB_DEFAULT_URL = 'wss://substrate.office.com/m365Copilot/Chathub';
export const DEFAULT_SOURCE = 'copilot.cloud.microsoft';

export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

/** copilot.com sessions are encrypted (JWE), so their expiry cannot be read; assume this lifetime. */
export const JWE_SESSION_TTL_SECONDS = 3600;
/** A token this close to expiry is treated as already expired. */
export const TOKEN_EXPIRY_SKEW_SECONDS = 60;
export const DEFAULT_TIMEOUT_MS = 120_000;

const CLIENT_INFO = Object.freeze({
  clientPlatform: 'ccmcopilot-web',
  clientAppName: 'Office',
  clientEntrypoint: 'ccmcopilot-officeweb',
  ProductCategory: 'Chat',
  clientAppType: 'Web',
  productEntryPoint: 'ChatPanel',
  deviceOS: 'Windows',
  deviceType: 'Desktop',
  clientPlatformVersion: '10',
});

export const CLIENT_INFO_BY_SOURCE = Object.freeze({
  'copilot.cloud.microsoft': CLIENT_INFO,
  'copilot.com': Object.freeze({ ...CLIENT_INFO, clientPlatform: 'copilotcom-web', clientEntrypoint: 'copilotcom-officeweb' }),
});

/** Each site must present its own Origin header on the WebSocket upgrade. */
export const ORIGINS = Object.freeze({
  'copilot.cloud.microsoft': 'https://copilot.cloud.microsoft',
  'copilot.com': 'https://copilot.com',
});

/** URL query values that differ between the enterprise (M365) and consumer surfaces. */
export const URL_PROFILES = Object.freeze({
  'copilot.cloud.microsoft': { licenseType: 'Starter', scenario: 'OfficeWebIncludedCopilot', sourceParam: '"officeweb"' },
  'copilot.com': { licenseType: 'Free', scenario: 'OfficeWebFreeConsumerCopilot', sourceParam: 'officeweb' },
});

export const KNOWN_SOURCES = Object.freeze(Object.keys(URL_PROFILES));

export const OPTIONS_SETS = Object.freeze([
  'search_result_progress_messages_with_search_queries', 'update_textdoc_response_after_streaming',
  'deepleo_networking_timeout_10minutes_canmore', 'enable_search_result_progress_messages',
  'cwc_flux_image', 'cwc_code_interpreter', 'cwc_code_interpreter_amsfix', 'cwcfluxgptv',
  'flux_v3_gptv_enable_upload_multi_image_in_turn_wo_ch', 'gptvnorm2048',
  'cwc_code_interpreter_citation_fix', 'code_interpreter_interactive_charts',
  'cwc_code_interpreter_interactive_charts_inline_image', 'code_interpreter_matplotlib_patching',
  'cwc_fileupload_odb', 'update_memory_plugin', 'add_custom_instructions', 'cwc_flux_v3',
  'flux_v3_progress_messages', 'enable_batch_token_processing', 'enable_gg_gpt',
  'enable_inferred_memory_read', 'cwc_table_context', 'flux_v3_references',
  'flux_v3_references_entities', 'flux_v3_references_ci', 'add_filestore_filetype',
  'cwc_code_interpreter_citation_sourceannotations', 'cdxcwc_code_interpreter_hallucinated_url_filter',
  'flux_v3_image_gen_enable_dimensions', 'flux_v3_image_gen_enable_non_watermarked_storage',
  'flux_v3_image_gen_enable_icon_dimensions', 'flux_v3_image_gen_enable_system_text_with_params',
  'flux_v3_image_gen_enable_designer_dimensions_meta_prompting_in_system_prompts',
  'flux_v3_image_gen_enable_story', 'rich_responses', 'enable_strongly_typed_bing_grounding_conversion',
  'web_search_citations_answer_cards', 'pages_citations', 'pages_citations_multiturn',
]);

/**
 * Options this gateway always switches off: Copilot's own code sandbox and its memory reader/writer,
 * so API traffic never ends up in, or draws on, the account holder's personal Copilot memory.
 */
export const DISABLED_OPTIONS_PATTERN = /code_interpreter|^update_memory_plugin$|^enable_inferred_memory_read$/;

export const ALLOWED_MESSAGE_TYPES = Object.freeze([
  'Chat', 'Suggestion', 'InternalSearchQuery', 'Disengaged', 'InternalLoaderMessage', 'Progress',
  'GeneratedCode', 'RenderCardRequest', 'AdsQuery', 'SemanticSerp', 'GenerateContentQuery',
  'GenerateGraphicArt', 'SearchQuery', 'ConfirmationCard', 'AuthError', 'DeveloperLogs',
  'TriggerPlugin', 'HintInvocation', 'MemoryUpdate', 'EndOfRequest', 'TriggerConfirmation',
  'ResumeInvokeAction', 'ResumeUserInputRequest', 'TriggerUserInputRequest', 'EscapeHatch',
  'TriggerPluginAuth', 'ResumePluginAuth', 'SideBySide', 'ReferencesListComplete',
  'CompleteExtension', 'TriggerExtension', 'SwitchRespondingEndpoint', 'PromotedCapabilities',
  'NetworkInfo', 'BillingInfo',
]);

export const ENTITY_ANNOTATION_TYPES = Object.freeze(['People', 'File', 'Event', 'Email', 'TeamsMessage']);

export const SIGNALR = Object.freeze({
  RECORD_SEPARATOR: '\x1e',
  TYPE_UPDATE: 1,
  TYPE_COMPLETION: 2,
  TYPE_STREAM_COMPLETION: 3,
  TYPE_INVOCATION: 4,
  TYPE_PING: 6,
  TYPE_CLOSE: 7,
});

/** The two model modes, selected on the wire by the `tone` field. Overridable in configs/copilot.json. */
export const DEFAULT_MODES = Object.freeze({
  quick: { tone: 'Gpt_5_6_Chat', timeoutMs: 120_000 },
  deep: { tone: 'Gpt_5_6_Reasoning', timeoutMs: 300_000 },
});
export const DEFAULT_MODE_ID = 'quick';
