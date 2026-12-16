// @ts-nocheck
import { Pool } from 'pg';

/** The pool of the API and of the worker. Each process opens up to 20 connections. */
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
});
