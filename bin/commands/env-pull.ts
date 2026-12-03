import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { select, confirm } from '@inquirer/prompts';
import { isInteractive } from '../utils/cli.js';
import { findSstConfig, extractSstProjectName, extractVaultPathOptions, resolveVaultSecretPath } from '../utils/sst-config.js';
import { pullSecrets, getSecretInfo, listAvailableStages } from '../../src/secrets-manager.js';
import { toEnvFileContent } from '../../src/dotenv.js';
import { toDotenvyFileContent } from '../../src/dotenvy.js';
import { toGodotenvFileContent, toGodotenvValue } from '../../src/godotenv.js';
import { resolveRuntimeOption } from '../utils/project.js';

/** The variables whose values Laravel Go can't read back from a `.env` file, by name. */
export function findUnwritableGoValues(variables: Record<string, string>): string[] {
  return Object.keys(variables).filter((key) => toGodotenvValue(variables[key]) === undefined);
}

export const envPullCommand = new Command('env:pull')
  .description('Pull environment variables from AWS Secrets Manager')
  .option('-s, --stage <stage>', 'SST stage name')
  .option('-p, --path <path>', 'Secrets Manager path (default: the RemoteEnvVault path in sst.config.ts, or /{app}/{stage}/env)')
  .option('-o, --output <file>', 'Output file path (default: .env.{stage})')
  .option('-f, --force', 'Overwrite existing file without confirmation')
  .option('--runtime <runtime>', 'php, rust, or go: how to write the file (default: detected from the current folder)')
  .action(async (options: { stage?: string; path?: string; output?: string; force?: boolean; runtime?: string }) => {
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
          console.log('Run this command again with the --stage <stage> flag to create the environment file.');
          process.exit(1);
        }

        if (!isInteractive()) {
          console.error(`Error: Pass the stage with --stage <stage>. Stages with secrets: ${availableStages.join(', ')}.`);
          process.exit(1);
        }

        stage = await select({
          message: 'Select the stage to pull from:',
          choices: availableStages.map(s => ({ name: s, value: s })),
        });
      }

      const secretPath = options.path || resolveVaultSecretPath(configPath, appName, stage);
      const outputFile = options.output || `.env.${stage}`;
      const outputPath = path.resolve(process.cwd(), outputFile);

      console.log(`Pulling environment variables from: ${secretPath}`);

      // Get info about the secret structure
      const secretInfo = await getSecretInfo(secretPath);

      if (!secretInfo) {
        console.error(`Error: No secrets found at ${secretPath}`);
        console.log('');
        console.log('To create secrets for this environment, run:');
        console.log(`  sst-laravel env:push --stage ${stage} --input .env.example`);
        process.exit(1);
      }

      if (secretInfo.chunked) {
        console.log(`Found ${secretInfo.totalKeys} variables in ${secretInfo.chunks} chunks`);
      }

      // Check if output file exists
      if (fs.existsSync(outputPath) && !options.force) {
        if (!isInteractive()) {
          console.error(`Error: ${outputFile} already exists. Pass --force to overwrite it, or --output for another file.`);
          process.exit(1);
        }

        const shouldOverwrite = await confirm({
          message: `File ${outputFile} already exists. Overwrite?`,
          default: false,
        });

        if (!shouldOverwrite) {
          console.log('Aborted.');
          process.exit(0);
        }
      }

      // Pull secrets from AWS
      const secrets = await pullSecrets(secretPath);

      if (!secrets) {
        console.error(`Error: Failed to pull secrets from ${secretPath}`);
        process.exit(1);
      }

      // Convert to .env format and write
      // Written so the app reads back exactly these values: Laravel Rust
      // and Laravel Go read .env files with other rules than Laravel.
      const runtime = resolveRuntimeOption(options.runtime, process.cwd());

      // A file without them would delete them from the vault on the next
      // env:push, so nothing is written.
      const unwritable = runtime === 'go' ? findUnwritableGoValues(secrets) : [];
      if (unwritable.length > 0) {
        console.error(`Error: ${unwritable.join(', ')} can't be written so Laravel Go reads ${unwritable.length === 1 ? 'its value' : 'their values'} back (a value that ends with " or \\ and has both a ' and a line break). ${outputFile} is unchanged. Pull with --runtime php to get every value in a file env:push reads back exactly, or change ${unwritable.length === 1 ? 'that value' : 'those values'} in the vault.`);
        process.exit(1);
      }

      const envContent = runtime === 'rust'
        ? toDotenvyFileContent(secrets)
        : runtime === 'go'
          ? toGodotenvFileContent(secrets)
          : toEnvFileContent(secrets);
      fs.writeFileSync(outputPath, envContent + '\n');

      console.log(`Successfully pulled ${Object.keys(secrets).length} variables to ${outputFile}`);
    } catch (error) {
      console.error('Error:', (error as Error).message);
      process.exit(1);
    }
  });
