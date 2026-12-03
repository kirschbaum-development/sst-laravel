import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { select, confirm } from '@inquirer/prompts';
import { isInteractive } from '../utils/cli.js';
import { findSstConfig, extractSstProjectName, extractVaultPathOptions, resolveVaultSecretPath } from '../utils/sst-config.js';
import { pushSecrets, getSecretInfo, needsChunking, listAvailableStages } from '../../src/secrets-manager.js';
import { parseEnvFile } from '../../src/dotenv.js';
import { loadDotenvyFile } from '../../src/dotenvy.js';
import { parseGodotenvFile } from '../../src/godotenv.js';
import { resolveRuntimeOption } from '../utils/project.js';

export const envPushCommand = new Command('env:push')
  .description('Push environment variables to AWS Secrets Manager')
  .option('-s, --stage <stage>', 'SST stage name')
  .option('-p, --path <path>', 'Secrets Manager path (default: the RemoteEnvVault path in sst.config.ts, or /{app}/{stage}/env)')
  .option('-i, --input <file>', 'Input file path (default: .env)')
  .option('-f, --force', 'Push without confirmation')
  .option('--runtime <runtime>', 'php, rust, or go: how to read the input file (default: detected from the current folder)')
  .action(async (options: { stage?: string; path?: string; input?: string; force?: boolean; runtime?: string }) => {
    try {
      const configPath = findSstConfig();

      if (!configPath) {
        console.error('Error: Could not find sst.config.ts or sst.config.js in current directory.');
        process.exit(1);
      }

      const appName = extractSstProjectName(configPath);

      if (!appName) {
        console.error('Error: Could not extract app name from SST config.');
        process.exit(1);
      }

      // Determine stage
      let stage = options.stage;
      if (!stage) {
        // Stages can only be listed under the default /{app}/{stage}/env path.
        if (options.path || extractVaultPathOptions(configPath).some(Boolean)) {
          console.error('Error: The secrets use a custom path. Pass the stage with --stage <stage>.');
          process.exit(1);
        }

        const availableStages = await listAvailableStages(appName);

        if (availableStages.length === 0) {
          console.log('No stages found in AWS Secrets Manager for this app.');
          console.log('Run this command again with the --stage <stage> flag so the environment file can be created.');
          process.exit(1);
        }

        if (!isInteractive()) {
          console.error(`Error: Pass the stage with --stage <stage>. Stages with secrets: ${availableStages.join(', ')}.`);
          process.exit(1);
        }

        stage = await select({
          message: 'Select the stage to push to:',
          choices: availableStages.map(s => ({ name: s, value: s })),
        });
      }

      const inputFile = options.input || '.env';
      const inputPath = path.resolve(process.cwd(), inputFile);

      // Check if input file exists
      if (!fs.existsSync(inputPath)) {
        console.error(`Error: Input file ${inputFile} not found.`);
        process.exit(1);
      }

      const secretPath = options.path || resolveVaultSecretPath(configPath, appName, stage);

      // Parse the .env file
      const content = fs.readFileSync(inputPath, 'utf-8');
      const { vars, resolved } = readVariables(content, resolveRuntimeOption(options.runtime, process.cwd()));

      if (resolved.length > 0) {
        console.log(`Note: ${resolved.join(', ')} refer to other variables, and are pushed with the values they have now. A deploy doesn't fill them in again: if one should follow a value SST Laravel sets (such as VITE_REVERB_HOST and REVERB_HOST), set it in config.environment.vars instead.`);
      }
      const varCount = Object.keys(vars).length;

      if (varCount === 0) {
        console.error('Error: No variables found in the input file.');
        process.exit(1);
      }

      console.log(`Found ${varCount} variables in ${inputFile}`);
      console.log(`Target: ${secretPath}`);

      // Check if chunking will be needed
      if (needsChunking(vars)) {
        console.log(`\nNote: Environment file exceeds AWS Secrets Manager limit and will be split into multiple chunks.`);
      }

      // Check if secrets already exist
      const existingInfo = await getSecretInfo(secretPath);

      if (existingInfo && !options.force) {
        if (existingInfo.chunked) {
          console.log(`\nWarning: ${existingInfo.totalKeys} variables already exist at this path (in ${existingInfo.chunks} chunks).`);
        } else {
          console.log(`\nWarning: ${existingInfo.totalKeys} variables already exist at this path.`);
        }

        if (!isInteractive()) {
          console.error(`Error: ${secretPath} already exists. Pass --force to overwrite the existing secrets.`);
          process.exit(1);
        }

        const shouldOverwrite = await confirm({
          message: 'Do you want to overwrite the existing secrets?',
          default: false,
        });

        if (!shouldOverwrite) {
          console.log('Aborted.');
          process.exit(0);
        }
      }

      // Push secrets to AWS
      console.log('\nPushing secrets to AWS Secrets Manager...');
      const result = await pushSecrets(secretPath, vars);

      if (result.chunked) {
        console.log(`Successfully pushed ${varCount} variables to ${secretPath} (split into ${result.chunks} chunks)`);
      } else {
        console.log(`Successfully pushed ${varCount} variables to ${secretPath}`);
      }
    } catch (error) {
      console.error('Error:', (error as Error).message);
      process.exit(1);
    }
  });

/**
 * The variables of the input file, as the app reads them. A RemoteEnvVault
 * holds the values themselves, so a Laravel Rust or Go app's file is read
 * the way the app reads it (dotenvy, godotenv), with references to other
 * variables of the file filled in, never from this machine's environment.
 * `resolved` lists the variables whose value came from a reference.
 */
export function readVariables(content: string, runtime: 'php' | 'rust' | 'go'): { vars: Record<string, string>; resolved: string[] } {
  if (runtime === 'php') {
    return { vars: parseEnvFile(content), resolved: [] };
  }

  const written = parseEnvFile(content);
  const vars = runtime === 'go' ? { ...parseGodotenvFile(content) } : loadDotenvyFile(content, {});

  return {
    vars,
    resolved: Object.keys(vars).filter((key) => /\$/.test(written[key] ?? '') && vars[key] !== written[key].replace(/\\\$/g, '$')),
  };
}
