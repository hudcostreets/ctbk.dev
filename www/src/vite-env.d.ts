/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Stadia's dev-machine key (`src/components/stadia.ts`); only the dev server sets it. */
  readonly VITE_STADIA_API_KEY?: string
}

declare module '*.module.css' {
  const classes: { readonly [key: string]: string }
  export default classes
}

declare module '*.css' {
  const src: string
  export default src
}
