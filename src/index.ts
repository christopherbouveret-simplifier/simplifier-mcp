#!/usr/bin/env node

/**
 * Simplifier MCP Server
 *
 * This MCP (Model Context Protocol) server enables integration with the Simplifier Low Code Platform.
 * It provides tools and capabilities for creating and managing:
 *
 * - Simplifier Connectors: Integration components that connect external systems
 * - BusinessObjects (BOs): Server-side executed JavaScript functions for business logic
 *
 * The server communicates with Simplifier's REST API to perform these operations.
 */

import { SimplifierMCPServer } from './server.js';
import { config as fullConfig, DisplayConfig, getConfig } from './config.js';
import { SimplifierClient } from './client/simplifier-client.js';
import { startErrorServer } from './error-server.js';
import { initUtcp } from './utcp/tools.js';
import { startHttpTransport } from './http-transport.js';

async function checkConnection(config: DisplayConfig) {
    // Check connection to Simplifier before starting the MCP server
    console.error('Checking connection to Simplifier...');

    try {
      // Without server credentials (MCP_AUTH=oauth) only the unauthenticated version endpoint can be checked
      const pingResult = fullConfig.hasServerCredentials
        ? await new SimplifierClient().ping()
        : await fetch(`${config.baseUrl}/client/2.0/version`).then(async r => {
            if (!r.ok) throw new Error(`HTTP ${r.status}: ${r.statusText}`);
            return typeof ((await r.json()) as { version?: unknown }).version === 'string';
          });

      if (pingResult === false) {
        // Server responded but didn't return expected "pong" message
        console.error('Simplifier server responded with unexpected format.');
        console.error('This might not be a Simplifier instance or the API endpoint has changed.');

        await startErrorServer({
          message: 'The server at the configured URL did not respond with the expected Simplifier API format.',
          details: 'The server responded but did not return the expected "pong" message. This URL might not point to a Simplifier instance.',
          baseUrl: config.baseUrl
        });

        // Keep process alive to serve the error page
        return false;
      }

      console.error('Connection to Simplifier successful!');
      return true;
    } catch (error) {
      // Network error, authentication error, or other connection issue
      console.error('Failed to connect to Simplifier:', error);

      let errorMessage = 'Failed to connect to the Simplifier server.';
      let errorDetails = '';

      if (error instanceof Error) {
        errorDetails = error.message;

        // Provide more specific error messages based on the error
        if (error.message.includes('ECONNREFUSED') || error.message.includes("fetch failed")) {
          errorMessage = 'Connection refused. The Simplifier server is not running or not accessible.';
        } else if (error.message.includes('ENOTFOUND')) {
          errorMessage = 'Could not resolve hostname. Check your SIMPLIFIER_BASE_URL.';
        } else if (error.message.includes('401') || error.message.includes('403')) {
          errorMessage = 'Authentication failed. Your SimplifierToken may be invalid or expired.';
        } else if (error.message.includes('404')) {
          errorMessage = 'The host was reachable, but the ping API endpoint was not found. This means this is not a Simplifier instance.';
        } else if (error.message.includes('timeout')) {
          errorMessage = 'Connection timeout. The server is not responding.';
        }
      }

      await startErrorServer({
        message: errorMessage,
        details: errorDetails,
        baseUrl: config.baseUrl
      });

      return false;
    }
}

async function main() {
  try {
    const config = getConfig();

    if(!config.skipConnectionTest) {
      if(!(await checkConnection(config))) {
        // do not exit while error server is running
        return;
      }
    }

    // Load the UTCP manifest (generic access to all Simplifier endpoints) before registering tools
    try {
      const utcp = await initUtcp(fullConfig);
      if (utcp) console.error(`UTCP layer: ${utcp.tools.size} manifest tools (mode ${fullConfig.utcp.mode})`);
    } catch (error) {
      console.error('UTCP layer disabled, manifest could not be loaded:', (error as Error).message);
    }

    // Connection successful, start the MCP server
    if (fullConfig.transport === 'http') {
      await startHttpTransport(fullConfig);
    } else {
      const server = new SimplifierMCPServer();
      await server.run();
    }
  } catch (error) {
    console.error('Failed to start Simplifier MCP Server:', error);
    process.exit(1);
  }
}

main();