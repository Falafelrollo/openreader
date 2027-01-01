# Selective Kokoro pronunciation refresh

Follow-up to the medial-apostrophe repair (PR #358); keep the pronunciation
parser fix independently reviewable.

- The public document-owned API previews changed phonemes in bounded pages
  using the same English Kokoro dictionaries and the pre-fix rule as a
  comparison. It synthesizes only an explicitly selected changed ordinal,
  under normal API admission and synthesis usage limits. The client cannot
  supply replacement source text, provider, or voice.
- The ready plan supplies an opaque correction identity scoped to owner,
  document/version, plan and audio settings. Rendering refuses stale
  identities and preserves canonical source text/offsets.
- Render output is a separately generated CBR MP3 fragment with exact
  word timings and checksums, **not** a mutation of the canonical playback
  sidecar, audiobook artifact or account preferences. Existing streams
  continue to use their existing cache. An authorized client may keep a
  separate correction cache and choose it for per-sentence playback.
- Only local English Kokoro MP3 and this pronunciation revision are covered;
  other providers are not invoked by refresh. The preview does not produce
  audio. Normal dictionary pronunciations are not selected.
- Tests: legacy-versus-current phonemes, service scope and selected ordinal,
  actual Kokoro synthesis + client cache comparison using a synthetic plan,
  checked API contract and worker/app types. Do not modify real library
  data to test this feature. Remove this plan after merging and retain the
  durable API documentation.
