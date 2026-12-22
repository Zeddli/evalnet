import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', '**/*.d.ts'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Plain-node scripts (they run outside tsx: snarkjs workers deadlock under it).
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: { URL: 'readonly', process: 'readonly', Buffer: 'readonly', console: 'readonly' },
    },
  },
);
