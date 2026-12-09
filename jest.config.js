// Same time zone as the plugin's tests: date tests cover a set logged just
// after local midnight, which only differs from UTC in a non-UTC zone.
// Setting process.env.TZ inside a test file has no effect.
process.env.TZ = "Europe/Rome";

module.exports = {
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": "ts-jest",
  },
  // Only the server's tests: the plugin's own tests run in the plugin repo
  roots: ["<rootDir>/src"],
  testMatch: ["**/__tests__/**/*.test.ts"],
  testPathIgnorePatterns: ["/node_modules/", "<rootDir>/plugin/"],
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json"],
  globals: {
    "ts-jest": {
      tsconfig: {
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        resolveJsonModule: true,
      },
    },
  },
  // The plugin's code (and its test helpers) under @app, with its obsidian mock
  moduleNameMapper: {
    "^obsidian$": "<rootDir>/plugin/__mocks__/obsidian.ts",
    "\\.(png|webp)$": "<rootDir>/plugin/__mocks__/image.ts",
    "^@app/(.*)$": "<rootDir>/plugin/app/$1",
  },
};
