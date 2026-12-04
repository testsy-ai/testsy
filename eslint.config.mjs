// `npm run lint` must stay at zero errors. The rules below are warnings because code written before linting does not
// meet them yet; they are tightened one at a time. Do not add inline disables to get around one.
import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores([
    '**/node_modules/**',
    'dist/**',
    'fixtures/**',
    'testsy-runs/**',
    '.qa/**',
    'packages/*/dist/**',
    'packages/*/fixtures/**',
    'packages/*/tests/fixtures/**',
  ]),
  {
    files: [
      'src/**/*.ts',
      'tests/**/*.ts',
      'scripts/**/*.ts',
      'packages/*/src/**/*.ts',
      'packages/*/tests/**/*.ts',
    ],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': 'warn',
      'no-empty': 'warn',
      'prefer-const': 'warn',
      'no-useless-escape': 'warn',
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
    },
  },
]);
