// Compatibility entry point for existing Gemini clients.
export * from './live/session.mjs'
export { LiveSession as GeminiLiveSession } from './live/session.mjs'
export * from './live/providers/gemini.mjs'
export {
  LIVE_TOOL_NAME,
  isSingleLiveInteraction,
  liveToolDeclarations,
  submitLiveProposal,
  formatToolOutcome,
} from './live/tools.mjs'
