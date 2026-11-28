// Floating image tags (`:latest`, no tag) in a unit's rendered compose: allowed, but warn.
// airstack steers toward version tags; it does not forbid a floating tag the owner chose.

import type { Issue } from '../fleet.js'
import { isPlainObject, type Plain } from '../merge.js'
import { floatingWarning, isFloating } from '../images.js'

export function checkImages(doc: Plain, key: string, file: string, issues: Issue[]): void {
  const services = isPlainObject(doc.services) ? doc.services : {}
  for (const [name, svc] of Object.entries(services)) {
    if (!isPlainObject(svc) || typeof svc.image !== 'string' || svc.image === '') continue
    if (isFloating(svc.image)) issues.push({ level: 'warn', file, key, message: floatingWarning(name, svc.image) })
  }
}
