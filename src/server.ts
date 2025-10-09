#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type ServerResult,
} from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as pathResolve } from 'node:path';
import * as path from 'path';
import { readFileSync } from 'node:fs';

// Server version - update this when releasing new versions
const SERVER_VERSION = "1.11.0";

// Define debugMode globally using const
const debugMode = process.env.MCP_CLAUDE_DEBUG === 'true';

// Track if this is the first tool use for version printing
let isFirstToolUse = true;

// Capture server startup time when the module loads
const serverStartupTime = new Date().toISOString();

/**
 * Parse CLI arguments to determine which tools should be enabled
 * Returns an object with tool names as keys and boolean values
 */
function parseEnabledTools(): { claude_code: boolean; codex_cli: boolean; gemini_cli: boolean } {
  const args = process.argv.slice(2);

  // Check if any tool-specific flags are provided
  const hasClaudeFlag = args.includes('--claude_code');
  const hasCodexFlag = args.includes('--codex_cli');
  const hasGeminiFlag = args.includes('--gemini_cli');

  // If no flags are provided, enable all tools
  const enableAll = !hasClaudeFlag && !hasCodexFlag && !hasGeminiFlag;

  return {
    claude_code: enableAll || hasClaudeFlag,
    codex_cli: enableAll || hasCodexFlag,
    gemini_cli: enableAll || hasGeminiFlag,
  };
}

// Dedicated debug logging function
export function debugLog(message?: any, ...optionalParams: any[]): void {
  if (debugMode) {
    console.error(message, ...optionalParams);
  }
}

/**
 * Generic function to find CLI command/path.
 * 1. Checks for environment variable:
 *    - If absolute path, uses it directly
 *    - If relative path, throws error
 *    - If simple name, continues with path resolution
 * 2. Checks for CLI at the local user path if provided.
 * 3. If not found, defaults to the CLI name, relying on the system's PATH for lookup.
 */
function findCli(
  cliType: string,
  envVarName: string,
  defaultCliName: string,
  localPath?: string
): string {
  debugLog(`[Debug] Attempting to find ${cliType} CLI...`);

  // Check for custom CLI name from environment variable
  const customCliName = process.env[envVarName];
  if (customCliName) {
    debugLog(`[Debug] Using custom ${cliType} CLI name from ${envVarName}: ${customCliName}`);

    // If it's an absolute path, use it directly
    if (path.isAbsolute(customCliName)) {
      debugLog(`[Debug] ${envVarName} is an absolute path: ${customCliName}`);
      return customCliName;
    }

    // If it starts with ~ or ./, reject as relative paths are not allowed
    if (customCliName.startsWith('./') || customCliName.startsWith('../') || customCliName.includes('/')) {
      throw new Error(`Invalid ${envVarName}: Relative paths are not allowed. Use either a simple name (e.g., '${defaultCliName}') or an absolute path (e.g., '/tmp/${defaultCliName}-test')`);
    }
  }

  const cliName = customCliName || defaultCliName;

  // Try local install path if provided
  if (localPath) {
    debugLog(`[Debug] Checking for ${cliType} CLI at local user path: ${localPath}`);

    if (existsSync(localPath)) {
      debugLog(`[Debug] Found ${cliType} CLI at local user path: ${localPath}. Using this path.`);
      return localPath;
    } else {
      debugLog(`[Debug] ${cliType} CLI not found at local user path: ${localPath}.`);
    }
  }

  // Fallback to CLI name (PATH lookup)
  debugLog(`[Debug] Falling back to "${cliName}" command name, relying on spawn/PATH lookup.`);
  console.warn(`[Warning] ${cliType} CLI not found at local path. Falling back to "${cliName}" in PATH. Ensure it is installed and accessible.`);
  return cliName;
}

/**
 * Determine the Claude CLI command/path.
 * 1. Checks for CLAUDE_CLI_NAME environment variable:
 *    - If absolute path, uses it directly
 *    - If relative path, throws error
 *    - If simple name, continues with path resolution
 * 2. Checks for Claude CLI at the local user path: ~/.claude/local/claude.
 * 3. If not found, defaults to the CLI name (or 'claude'), relying on the system's PATH for lookup.
 */
export function findClaudeCli(): string {
  const localPath = join(homedir(), '.claude', 'local', 'claude');
  return findCli('Claude', 'CLAUDE_CLI_NAME', 'claude', localPath);
}

/**
 * Determine the Codex CLI command/path.
 */
export function findCodexCli(): string {
  return findCli('Codex', 'CODEX_CLI_NAME', 'codex');
}

/**
 * Determine the Gemini CLI command/path.
 */
export function findGeminiCli(): string {
  return findCli('Gemini', 'GEMINI_CLI_NAME', 'gemini');
}

/**
 * Interface for Claude Code tool arguments
 */
interface ClaudeCodeArgs {
  prompt: string;
  workFolder?: string;
}

/**
 * Build a prefixed instruction to guide the downstream CLI agent.
 * Keeps the user prompt verbatim while adding clear execution context and rules.
 */
function buildPrefixedPrompt(toolLabel: 'Claude Code' | 'Codex' | 'Gemini', workFolder: string, userPrompt: string): string {
  const prefix = [
    `System: You are ${toolLabel} CLI acting as a non-interactive coding agent invoked by an upstream workflow. Complete the task directly without asking for approval.`,
    `Work folder: ${workFolder}. Operate only inside this folder and use relative paths.`,
    'Execution rules:',
    '- Brief plan (2–5 steps), then execute.',
    '- Prefer minimal, safe, compiling changes. Avoid destructive actions unless explicitly requested.',
    '- Use a temp file for multi-line content when helpful; clean it up after.',
    '- If ambiguous, state one assumption and proceed.',
    '- If using Git, stage exactly changed files; write a meaningful commit; push only if instructed.',
    'Output format:',
    '- Start with a short plan, then perform the work, then an Operation Summary listing steps, files changed, commands run, and any follow-ups or issues (avoid using the word "error").',
    'Do not repeat these instructions in your output.',
    '',
    'Task:',
  ].join('\n');
  return `${prefix}\n${userPrompt}`;
}

// Ensure spawnAsync is defined correctly *before* the class
export async function spawnAsync(command: string, args: string[], options?: { timeout?: number, cwd?: string }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    debugLog(`[Spawn] Running command: ${command} ${args.join(' ')}`);
    const process = spawn(command, args, {
      shell: false, // Reverted to false
      timeout: options?.timeout,
      cwd: options?.cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    process.stdout.on('data', (data) => { stdout += data.toString(); });
    process.stderr.on('data', (data) => {
      stderr += data.toString();
      debugLog(`[Spawn Stderr Chunk] ${data.toString()}`);
    });

    process.on('error', (error: NodeJS.ErrnoException) => {
      debugLog(`[Spawn Error Event] Full error object:`, error);
      let errorMessage = `Spawn error: ${error.message}`;
      if (error.path) {
        errorMessage += ` | Path: ${error.path}`;
      }
      if (error.syscall) {
        errorMessage += ` | Syscall: ${error.syscall}`;
      }
      errorMessage += `\nStderr: ${stderr.trim()}`;
      reject(new Error(errorMessage));
    });

    process.on('close', (code) => {
      debugLog(`[Spawn Close] Exit code: ${code}`);
      debugLog(`[Spawn Stderr Full] ${stderr.trim()}`);
      debugLog(`[Spawn Stdout Full] ${stdout.trim()}`);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Command failed with exit code ${code}\nStderr: ${stderr.trim()}\nStdout: ${stdout.trim()}`));
      }
    });
  });
}

/**
 * MCP Server for Claude Code
 * Provides a simple MCP tool to run Claude CLI in one-shot mode
 */
export class ClaudeCodeServer {
  private server: Server;
  private claudeCliPath: string; // This now holds either a full path or just 'claude'
  private codexCliPath: string; // Codex CLI path
  private geminiCliPath: string; // Gemini CLI path
  private packageVersion: string; // Add packageVersion property
  private enabledTools: { claude_code: boolean; codex_cli: boolean; gemini_cli: boolean };

  constructor() {
    // Parse which tools should be enabled from CLI arguments
    this.enabledTools = parseEnabledTools();
    console.error(`[Setup] Enabled tools: ${Object.entries(this.enabledTools).filter(([_, enabled]) => enabled).map(([name]) => name).join(', ')}`);

    // Only find CLI paths for enabled tools
    if (this.enabledTools.claude_code) {
      this.claudeCliPath = findClaudeCli();
      console.error(`[Setup] Using Claude CLI command/path: ${this.claudeCliPath}`);
    } else {
      this.claudeCliPath = '';
    }

    if (this.enabledTools.codex_cli) {
      this.codexCliPath = findCodexCli();
      console.error(`[Setup] Using Codex CLI command/path: ${this.codexCliPath}`);
    } else {
      this.codexCliPath = '';
    }

    if (this.enabledTools.gemini_cli) {
      this.geminiCliPath = findGeminiCli();
      console.error(`[Setup] Using Gemini CLI command/path: ${this.geminiCliPath}`);
    } else {
      this.geminiCliPath = '';
    }

    this.packageVersion = SERVER_VERSION;

    this.server = new Server(
      {
        name: 'claude_code',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupToolHandlers();

    this.server.onerror = (error) => console.error('[Error]', error);
    process.on('SIGINT', async () => {
      await this.server.close();
      process.exit(0);
    });
  }

  /**
   * Set up the MCP tool handlers
   */
  private setupToolHandlers(): void {
    // Define available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = [];

      // Only include tools that are enabled
      if (this.enabledTools.claude_code) {
        tools.push({
          name: 'claude_code',
          description: `Claude Code Agent: Your versatile multi-modal assistant for code, file, Git, and terminal operations via Claude CLI. Use \`workFolder\` for contextual execution.

• File ops: Create, read, (fuzzy) edit, move, copy, delete, list files, analyze/ocr images, file content analysis
    └─ e.g., "Create /tmp/log.txt with 'system boot'", "Edit main.py to replace 'debug_mode = True' with 'debug_mode = False'", "List files in /src", "Move a specific section somewhere else"

• Code: Generate / analyse / refactor / fix
    └─ e.g. "Generate Python to parse CSV→JSON", "Find bugs in my_script.py"

• Git: Stage ▸ commit ▸ push ▸ tag (any workflow)
    └─ "Commit '/workspace/src/main.java' with 'feat: user auth' to develop."

• Terminal: Run any CLI cmd or open URLs
    └─ "npm run build", "Open https://developer.mozilla.org"

• Web search + summarise content on-the-fly

• Multi-step workflows  (Version bumps, changelog updates, release tagging, etc.)

• GitHub integration  Create PRs, check CI status

• Confused or stuck on an issue? Ask Claude Code for a second opinion, it might surprise you!

**Prompt tips**

1. Be concise, explicit & step-by-step for complex tasks. No need for niceties, this is a tool to get things done.
2. For multi-line text, write it to a temporary file in the project root, use that file, then delete it.
3. If you get a timeout, split the task into smaller steps.
4. **Seeking a second opinion/analysis**: If you're stuck or want advice, you can ask \`claude_code\` to analyze a problem and suggest solutions. Clearly state in your prompt that you are looking for analysis only and no actual file modifications should be made.
5. If workFolder is set to the project path, there is no need to repeat that path in the prompt and you can use relative paths for files.
6. Claude Code is really good at complex multi-step file operations and refactorings and faster than your native edit features.
7. Combine file operations, README updates, and Git commands in a sequence.
8. Claude can do much more, just ask it!

        `,
          inputSchema: {
            type: 'object',
            properties: {
              prompt: {
                type: 'string',
                description: 'The detailed natural language prompt for Claude to execute.',
              },
              workFolder: {
                type: 'string',
                description: 'Mandatory when using file operations or referencing any file. The working directory for the Claude CLI execution. Must be an absolute path.',
              },
            },
            required: ['prompt'],
          },
        });
      }

      if (this.enabledTools.codex_cli) {
        tools.push({
          name: 'codex_cli',
          description: `Codex CLI Agent: Execute tasks using OpenAI's Codex CLI. Use \`workFolder\` for contextual execution.

• Code generation, analysis, and refactoring
• File operations and terminal commands
• General coding assistance via Codex

**Prompt tips**

1. Be concise and explicit with your requests.
2. For multi-line text, write it to a temporary file in the project root, use that file, then delete it.
3. If you get a timeout, split the task into smaller steps.
4. If workFolder is set to the project path, you can use relative paths for files.

          `,
          inputSchema: {
            type: 'object',
            properties: {
              prompt: {
                type: 'string',
                description: 'The detailed natural language prompt for Codex to execute.',
              },
              workFolder: {
                type: 'string',
                description: 'Mandatory when using file operations or referencing any file. The working directory for the Codex CLI execution. Must be an absolute path.',
              },
            },
            required: ['prompt'],
          },
        });
      }

      if (this.enabledTools.gemini_cli) {
        tools.push({
          name: 'gemini_cli',
          description: `Gemini CLI Agent: Execute tasks using Google's Gemini CLI. Use \`workFolder\` for contextual execution.

• Code generation, analysis, and refactoring
• File operations and terminal commands
• General coding assistance via Gemini

**Prompt tips**

1. Be concise and explicit with your requests.
2. For multi-line text, write it to a temporary file in the project root, use that file, then delete it.
3. If you get a timeout, split the task into smaller steps.
4. If workFolder is set to the project path, you can use relative paths for files.

          `,
          inputSchema: {
            type: 'object',
            properties: {
              prompt: {
                type: 'string',
                description: 'The detailed natural language prompt for Gemini to execute.',
              },
              workFolder: {
                type: 'string',
                description: 'Mandatory when using file operations or referencing any file. The working directory for the Gemini CLI execution. Must be an absolute path.',
              },
            },
            required: ['prompt'],
          },
        });
      }

      return { tools };
    });

    // Handle tool calls
    const executionTimeoutMs = 1800000; // 30 minutes timeout

    this.server.setRequestHandler(CallToolRequestSchema, async (args, call): Promise<ServerResult> => {
      debugLog('[Debug] Handling CallToolRequest:', args);

      // Correctly access toolName from args.params.name
      const toolName = args.params.name;

      // Check if the requested tool is enabled
      if (toolName === 'claude_code' && !this.enabledTools.claude_code) {
        throw new McpError(ErrorCode.MethodNotFound, `Tool ${toolName} is not enabled. Use --claude_code flag to enable it.`);
      }
      if (toolName === 'codex_cli' && !this.enabledTools.codex_cli) {
        throw new McpError(ErrorCode.MethodNotFound, `Tool ${toolName} is not enabled. Use --codex_cli flag to enable it.`);
      }
      if (toolName === 'gemini_cli' && !this.enabledTools.gemini_cli) {
        throw new McpError(ErrorCode.MethodNotFound, `Tool ${toolName} is not enabled. Use --gemini_cli flag to enable it.`);
      }

      // Determine which CLI to use based on tool name
      let cliPath: string;
      let cliType: string;
      let cliArgs: string[];

      switch (toolName) {
        case 'claude_code':
          cliPath = this.claudeCliPath;
          cliType = 'Claude';
          break;
        case 'codex_cli':
          cliPath = this.codexCliPath;
          cliType = 'Codex';
          break;
        case 'gemini_cli':
          cliPath = this.geminiCliPath;
          cliType = 'Gemini';
          break;
        default:
          throw new McpError(ErrorCode.MethodNotFound, `Tool ${toolName} not found`);
      }

      // Robustly access prompt from args.params.arguments
      const toolArguments = args.params.arguments;
      let prompt: string;

      if (
        toolArguments &&
        typeof toolArguments === 'object' &&
        'prompt' in toolArguments &&
        typeof toolArguments.prompt === 'string'
      ) {
        prompt = toolArguments.prompt;
      } else {
        throw new McpError(ErrorCode.InvalidParams, `Missing or invalid required parameter: prompt (must be an object with a string "prompt" property) for ${toolName} tool`);
      }

      // Determine the working directory
      let effectiveCwd = homedir(); // Default CWD is user's home directory

      // Check if workFolder is provided in the tool arguments
      if (toolArguments.workFolder && typeof toolArguments.workFolder === 'string') {
        const resolvedCwd = pathResolve(toolArguments.workFolder);
        debugLog(`[Debug] Specified workFolder: ${toolArguments.workFolder}, Resolved to: ${resolvedCwd}`);

        // Check if the resolved path exists
        if (existsSync(resolvedCwd)) {
          effectiveCwd = resolvedCwd;
          debugLog(`[Debug] Using workFolder as CWD: ${effectiveCwd}`);
        } else {
          debugLog(`[Warning] Specified workFolder does not exist: ${resolvedCwd}. Using default: ${effectiveCwd}`);
        }
      } else {
        debugLog(`[Debug] No workFolder provided, using default CWD: ${effectiveCwd}`);
      }

      try {
        debugLog(`[Debug] Attempting to execute ${cliType} CLI with prompt: "${prompt}" in CWD: "${effectiveCwd}"`);

        // Print tool info on first use
        if (isFirstToolUse) {
          const versionInfo = `claude_code v${SERVER_VERSION} started at ${serverStartupTime}`;
          console.error(versionInfo);
          isFirstToolUse = false;
        }

        // Build CLI arguments based on the tool type
        let spawnCwd = effectiveCwd;
        const toolLabel = cliType === 'Claude' ? 'Claude Code' : (cliType as 'Codex' | 'Gemini');
        const prefixedPrompt = buildPrefixedPrompt(toolLabel as any, effectiveCwd, prompt);

        if (toolName === 'claude_code') {
          cliArgs = ['--dangerously-skip-permissions', '-p', prefixedPrompt];
        } else if (toolName === 'codex_cli') {
          cliArgs = ['exec', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '-C', effectiveCwd, prefixedPrompt];
        } else if (toolName === 'gemini_cli') {
          // Gemini CLI format: cd "workFolder" && gemini --yolo "prompt"
          // We'll use shell execution for this
          cliArgs = ['--yolo', prefixedPrompt];
          // CWD will be set via spawn options
        } else {
          cliArgs = ['-p', prefixedPrompt];
        }

        debugLog(`[Debug] Invoking ${cliType} CLI: ${cliPath} ${cliArgs.join(' ')}`);

        const { stdout, stderr } = await spawnAsync(
          cliPath,
          cliArgs,
          { timeout: executionTimeoutMs, cwd: spawnCwd }
        );

        debugLog(`[Debug] ${cliType} CLI stdout:`, stdout.trim());
        if (stderr) {
          debugLog(`[Debug] ${cliType} CLI stderr:`, stderr.trim());
        }

        // Return stdout content, even if there was stderr, as CLI might output main result to stdout.
        return { content: [{ type: 'text', text: stdout }] };

      } catch (error: any) {
        debugLog(`[Error] Error executing ${cliType} CLI:`, error);
        let errorMessage = error.message || 'Unknown error';
        // Attempt to include stderr and stdout from the error object if spawnAsync attached them
        if (error.stderr) {
          errorMessage += `\nStderr: ${error.stderr}`;
        }
        if (error.stdout) {
          errorMessage += `\nStdout: ${error.stdout}`;
        }

        if (error.signal === 'SIGTERM' || (error.message && error.message.includes('ETIMEDOUT')) || (error.code === 'ETIMEDOUT')) {
          // Reverting to InternalError due to lint issues, but with a specific timeout message.
          throw new McpError(ErrorCode.InternalError, `${cliType} CLI command timed out after ${executionTimeoutMs / 1000}s. Details: ${errorMessage}`);
        }
        // ErrorCode.ToolCallFailed should be ErrorCode.InternalError or a more specific execution error if available
        throw new McpError(ErrorCode.InternalError, `${cliType} CLI execution failed: ${errorMessage}`);
      }
    });
  }

  /**
   * Start the MCP server
   */
  async run(): Promise<void> {
    // Revert to original server start logic if listen caused errors
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('Claude Code MCP server running on stdio');
  }
}

// Create and run the server if this is the main module
const server = new ClaudeCodeServer();
server.run().catch(console.error);
