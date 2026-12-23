import { Hono } from "hono"
import type { Env } from "../config/env"

export const healthRoute = new Hono<{ Bindings: Env }>()

healthRoute.get("/health", (c) => c.text("ok", 200))
