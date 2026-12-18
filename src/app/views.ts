import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import type { ViewProps } from '../contracts'
import type { Ui } from './prefs'

type ViewModule = { default: ComponentType<ViewProps> }

// Each view is a separate chunk; only the selected one is downloaded.
const modules = import.meta.glob<ViewModule>(['../opus/index.tsx', '../neon/index.tsx'])
const cache = new Map<Ui, LazyExoticComponent<ComponentType<ViewProps>>>()

export function loadView(ui: Ui) {
  let view = cache.get(ui)
  if (!view) {
    const load = modules[`../${ui}/index.tsx`]
    if (!load) throw new Error(`找不到界面 ${ui}`)
    view = lazy(load)
    cache.set(ui, view)
  }
  return view
}
