/**
 * The apps of a media server that Outpost holds an address and an API key for
 * (docs/modules/integrations-media.md). This table is the only list of them: the settings, the
 * page's answer, the references and what a machine lacks all loop over it, so an app added here
 * is added everywhere.
 */
export type MediaApp = { readonly id: string; readonly label: string }

export const MEDIA_APPS: readonly MediaApp[] = Object.freeze([
  { id: 'sonarr', label: 'Sonarr' },
  { id: 'radarr', label: 'Radarr' },
  { id: 'prowlarr', label: 'Prowlarr' },
  { id: 'bazarr', label: 'Bazarr' },
  { id: 'cleanuparr', label: 'Cleanuparr' },
  { id: 'sabnzbd', label: 'SABnzbd' },
  { id: 'qbittorrent', label: 'qBittorrent' },
  { id: 'seerr', label: 'Seerr' },
])

/** The store's name for an app's key: the one name its settings may hold. */
export const mediaSecret = (id: string): string => `media-${id}`

/** The health record's key for an app (integration-health.mjs), as a host has `host:<name>`. */
export const mediaHealthKey = (id: string): string => `media:${id}`

/**
 * An app's address without its trailing slash, or `''` for what is not one. No user, query or
 * fragment: a password or a key written there would be kept in `settings.json`, exported and
 * answered by the API.
 */
export function mediaAddress(value: unknown): string {
  const url = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  return /^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/i.test(url) ? url : ''
}
