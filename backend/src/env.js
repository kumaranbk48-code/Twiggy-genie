// Load local settings from the project .env file (for example LLM_API_KEY).
// In production there is usually no .env file: the hosting provider sets
// environment variables directly, so a missing file is not an error.
// Existing environment variables are never overwritten by loadEnvFile.
try {
  process.loadEnvFile();
} catch {
  try {
    process.loadEnvFile(new URL('../../.env', import.meta.url));
  } catch {
    // No .env file. Use the environment as provided by the host.
  }
}
