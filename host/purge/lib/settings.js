import { switchSettings } from '../../shared/settings.js'

export const DEFAULT_SETTINGS = Object.freeze({
  anchor: true,
  refusalRetry: true,
  stripHostLimits: true,
})

export const { pickSwitches, normalizeSettings, readSettings, writeSettings } = switchSettings(DEFAULT_SETTINGS)
