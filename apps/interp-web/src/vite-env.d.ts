/// <reference types="vite/client" />

declare module 'virtual:horrible-modules' {
  import type { ModuleEntry } from '@horrible/core';
  export const modules: ModuleEntry[];
}
