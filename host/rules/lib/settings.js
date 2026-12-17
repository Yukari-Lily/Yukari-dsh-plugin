import { switchSettings } from '../../shared/settings.js'

export const DEFAULT_SETTINGS = Object.freeze({
  global: true,
  project: true,
  tailAnchor: true,
})

export const { pickSwitches, normalizeSettings, readSettings, writeSettings } = switchSettings(DEFAULT_SETTINGS)
