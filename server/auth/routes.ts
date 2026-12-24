import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import { createRequireAuth, type AuthMiddlewareOptions } from "./middleware.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ProjectMeta = {
  hash: string;
  name: string;
  withheldSecretFiles: string[];
  fileCount?: number;
  ownerUserId?: string;
};

export function createAuthRouter(dataDir: string, authOptions: AuthMiddlewareOptions = {}): Router {
  const projectsDir = path.join(dataDir, "projects");
  const requireAuth = createRequireAuth(authOptions);
  const router = Router();

  // Confirms the server accepts the caller's Supabase access token and returns
  // the verified user identity (never trusting any ID sent in the request body).
  router.get("/auth/me", requireAuth, (req, res) => {
    res.json({ user: req.authUser });
  });

  // Authorizes a signed-in user to resume an uploaded project after login.
  // A project ID alone never grants access: the project must already belong to
  // this user OR have been uploaded from this browser's HttpOnly session.
  router.post("/projects/:id/claim", requireAuth, (req, res) => {
    const id = String(req.params.id);
    const metaPath = path.join(projectsDir, id, "meta.json");
    if (!UUID.test(id) || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: "That uploaded project is missing or has expired. Upload it again." });
      return;
    }

    const meta: ProjectMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const userId = req.authUser!.id;

    if (meta.ownerUserId && meta.ownerUserId !== userId) {
      res.status(403).json({ error: "You do not have permission to access this uploaded project." });
      return;
    }

    if (!meta.ownerUserId) {
      const uploadedHere = Boolean(req.session?.uploadedProjectIds?.includes(id));
      if (!uploadedHere) {
        res.status(403).json({ error: "We couldn't verify that you uploaded this project. Please upload the zip again." });
        return;
      }
      meta.ownerUserId = userId;
      fs.writeFileSync(metaPath, JSON.stringify(meta));
    }

    res.json({ ok: true, projectId: id });
  });

  // Binds an upcoming Vercel OAuth install redirect to the verified Supabase
  // user so another account on the same browser cannot inherit the connection.
  router.post("/auth/vercel/prepare", requireAuth, (req, res) => {
    if (!req.session) {
      res.json({ ok: true });
      return;
    }
    req.session.pendingVercelUserId = req.authUser!.id;
    req.session.save(() => {
      res.json({ ok: true });
    });
  });

  // Clears session-scoped uploaded project ownership on sign-out without
  // globally uninstalling the user's Vercel integration.
  router.post("/auth/logout", (req, res) => {
    if (!req.session) {
      res.json({ ok: true });
      return;
    }
    delete req.session.uploadedProjectIds;
    delete req.session.pendingVercelUserId;
    // Clear Vercel session reference if it belonged to a signed-in user so a
    // subsequent user on a shared browser cannot accidentally inherit it.
    if (req.session.vercelOwnerUserId) {
      delete req.session.vercel;
      delete req.session.vercelOwnerUserId;
    }
    req.session.save(() => {
      res.json({ ok: true });
    });
  });

  return router;
}
