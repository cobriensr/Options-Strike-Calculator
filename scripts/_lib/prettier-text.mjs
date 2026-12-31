/**
 * What Prettier makes of one file's text, as the chain's `prettier --write`
 * and CI's `prettier --check` would: the step format-staged.mjs runs on a
 * staged file, and full-gate-record.mjs on a file that changed during a full
 * gate.
 *
 * Node builtins only, and no `prettier` import: the caller loads it, with
 * import(), when there is a file to format. A module that imports this one
 * loads in a worktree with no node_modules.
 */
import path from 'node:path';

/** The extensions of Prettier's glob in `review:steps` (package.json). */
export const EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx'];

/**
 * `text` as Prettier formats it for the file `name`, with the config and the
 * ignore files of the repository at `root` (the CLI's own two: `.gitignore` and
 * `.prettierignore`), or null when Prettier ignores the file. Throws when
 * Prettier cannot parse the text.
 *
 * @param {object} input
 * @param {typeof import('prettier')} input.prettier
 * @param {string} input.root The repository's top folder.
 * @param {string} input.name The file's path from `root`.
 * @param {string} input.text
 * @returns {Promise<string | null>}
 */
export async function prettierText({ prettier, root, name, text }) {
  const abs = path.join(root, name);
  const ignorePath = [
    path.join(root, '.gitignore'),
    path.join(root, '.prettierignore'),
  ];
  if ((await prettier.getFileInfo(abs, { ignorePath })).ignored) return null;
  // .editorconfig too, as the Prettier CLI reads it.
  const config = await prettier.resolveConfig(abs, { editorconfig: true });
  return prettier.format(text, { ...config, filepath: abs });
}
