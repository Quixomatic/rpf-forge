/** Vite's `?worker&url`: the file built as its own module, imported as its URL (the capture AudioWorklet). */
declare module '*?worker&url' {
    const url: string;
    export default url;
}
