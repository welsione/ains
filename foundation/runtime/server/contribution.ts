import type { FastifyInstance } from 'fastify';
import type { DatabaseConnection } from './database.js';
import type { ContractRegistry } from '../contracts/schema-registry.js';

export type ServerContribution = (context: {
  id: string;
  app: FastifyInstance;
  db: DatabaseConnection;
  contracts: ContractRegistry;
}) => void | Promise<void>;
