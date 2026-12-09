// test/jest-test-utils-offline.config.js
//
// Offline-only Jest entry for test utilities (Issue #11).
// - collects only the offline test-utils specs: no globalSetup / globalTeardown,
//   never prepares, seeds or cleans a database;
// - real-DB describes inside these specs stay skipped because the enabling env
//   var is removed below: this entry is offline-only by construction;
// - integration/e2e specs with explicit enable switches keep their own gates and
//   are NOT collected here.
delete process.env.E2E_OWNED_FIXTURE_SPECS;

const path = require('path');

module.exports = {
  rootDir: path.resolve(__dirname, '..'),
  testEnvironment: 'node',
  moduleFileExtensions: ['ts', 'js', 'json'],
  testMatch: [
    '<rootDir>/test/utils/*.spec.ts',
    '<rootDir>/test/utils/e2e-owned-fixture.e2e-spec.ts',
  ],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  transform: {
    '^.+\\.(t|j)s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
  },
  dependencyExtractor: '<rootDir>/test/jest-type-dependency-extractor.js',
  setupFiles: ['tsconfig-paths/register'],
  moduleNameMapper: {
    '^@src/(.*)$': '<rootDir>/src/$1',
    '^@core/(.*)$': '<rootDir>/src/core/$1',
    '^@modules/(.*)$': '<rootDir>/src/modules/$1',
    '^@usecases/(.*)$': '<rootDir>/src/usecases/$1',
    '^@adapters/(.*)$': '<rootDir>/src/adapters/$1',
    '^@shared/(.*)$': '<rootDir>/src/shared/$1',
    '^@app-types/(.*)$': '<rootDir>/src/types/$1',
    '^src/(.*)$': '<rootDir>/src/$1',
  },
  testTimeout: 30000,
};
