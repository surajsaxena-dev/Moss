/// <reference types="vite/client" />

declare module 'virtual:rumi-design.css';

interface ImportMetaEnv {
  /** The version of Moss, from package.json (vite.config.ts). */
  readonly MOSS_VERSION: string;
}
