/**
 * Starts every local fake the money-layer tests need, in one process:
 *   - OpenAI      http://127.0.0.1:54399/v1   (scripts/mock-openai.mjs)
 *   - RevenueCat  http://127.0.0.1:54398/v1   (scripts/mock-revenuecat.mjs)
 *   - OpenAI's usage and costs API, and Langfuse   http://127.0.0.1:54397   (scripts/mock-reports.mjs)
 *
 * Run: npm run mocks   (and, in another terminal, npm run functions:mock)
 */
import './mock-openai.mjs';
import './mock-revenuecat.mjs';
import './mock-reports.mjs';
