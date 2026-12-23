import { Hono } from "hono"
import type { Env } from "../config/env"

export const healthRoute = new Hono<{ Bindings: Env }>()

healthRoute.get("/health", (c) => {
  return c.json({ ok: true, service: "indo-tw-translate-bot" })
})
