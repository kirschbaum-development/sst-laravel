// Stands in for `vite build`: compiles the public VITE_* variables it gets
// into public/build/app.js, as Vite does, so the tests can read them back.
import { mkdirSync, writeFileSync } from 'node:fs';

const variables = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('VITE_')));

mkdirSync('public/build', { recursive: true });
writeFileSync('public/build/app.js', `window.env = ${JSON.stringify(variables)};\n`);
