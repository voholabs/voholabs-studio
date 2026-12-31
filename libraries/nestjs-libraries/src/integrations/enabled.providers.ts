// Channels we currently support connecting. The Add Channel screen shows
// everything else as "Coming soon", and connect links (the agent tools and the
// public API) are only made for these. Its own file, without imports, so the
// frontend can load it too.
export const ENABLED_PROVIDERS = [
  'youtube',
  'facebook',
  'instagram',
  'instagram-standalone',
  'linkedin',
  'linkedin-page',
  'x',
  'threads',
  'tiktok',
  'discord',
  'sanity',
];
