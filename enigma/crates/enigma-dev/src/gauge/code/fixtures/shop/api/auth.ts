// @ts-nocheck
import { readFileSync } from 'node:fs';
import type { NextFunction, Request, Response } from 'express';

const KEYS_FILE = process.env.API_KEYS_FILE ?? 'keys.json';

export function requireUser(req: Request, res: Response, next: NextFunction) {
  const token = req.get('authorization')?.replace('Bearer ', '');
  const keys = new Set<string>(JSON.parse(readFileSync(KEYS_FILE, 'utf8')));
  if (!token || !keys.has(token)) {
    res.status(401).json({ error: 'Sign in first.' });
    return;
  }
  next();
}
