// SPDX-FileCopyrightText: Copyright 2025 New Vector Ltd.
// SPDX-FileCopyrightText: Copyright 2025, 2026 Element Creations Ltd.
//
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial

import { expect, test, type Page, type Route } from "@playwright/test";

const SERVER = "example.test";
const HOMESERVER = "https://hs.example.test";
const MXID = "@placeholder-admin:example.test";
const CLIENT_ID = "placeholder-client-id";
const INITIAL_ACCESS = "placeholder-access-token";
const INITIAL_REFRESH = "placeholder-refresh-token";
const RESTORED_ACCESS = "placeholder-restored-access-token";
const RESTORED_REFRESH = "placeholder-restored-refresh-token";

interface HomeserverGates {
  releaseTokenResponse: () => void;
  tokenSeen: Promise<true>;
  revokeSeen: Promise<true>;
  tokenBodies: string[];
  authorizationHeaders: string[];
}

function persistedSession(expiresAt: number): string {
  return JSON.stringify({
    state: {
      authorizationSession: null,
      credentials: {
        serverName: SERVER,
        clientId: CLIENT_ID,
        accessToken: INITIAL_ACCESS,
        refreshToken: INITIAL_REFRESH,
        expiresAt,
        static: false,
      },
    },
    version: 0,
  });
}

function fulfillJson(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function createGate(): { promise: Promise<true>; open: () => void } {
  let openGate!: (value: true) => void;
  const promise = new Promise<true>((resolve) => {
    openGate = resolve;
  });
  return {
    promise,
    open: () => {
      openGate(true);
    },
  };
}

async function installHomeserver(page: Page): Promise<HomeserverGates> {
  const tokenWaiters: (() => void)[] = [];
  let tokenReleased = false;
  const tokenSeen = createGate();
  const revokeSeen = createGate();
  const tokenBodies: string[] = [];
  const authorizationHeaders: string[] = [];

  const releaseTokenResponse = () => {
    tokenReleased = true;
    for (const resolve of tokenWaiters) resolve();
    tokenWaiters.length = 0;
  };

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
      await route.continue();
      return;
    }

    const path = url.pathname;
    const authorization = route.request().headers()["authorization"];
    if (authorization) authorizationHeaders.push(authorization);

    if (path === "/.well-known/matrix/client") {
      await fulfillJson(route, { "m.homeserver": { base_url: HOMESERVER } });
      return;
    }

    if (path.endsWith("/auth_metadata")) {
      await fulfillJson(route, {
        issuer: HOMESERVER,
        authorization_endpoint: `${HOMESERVER}/authorize`,
        token_endpoint: `${HOMESERVER}/oauth/token`,
        registration_endpoint: `${HOMESERVER}/register`,
        revocation_endpoint: `${HOMESERVER}/oauth/revoke`,
      });
      return;
    }

    if (path === "/oauth/token") {
      tokenBodies.push(route.request().postData() ?? "");
      tokenSeen.open();
      if (!tokenReleased) {
        await new Promise<void>((resolve) => {
          tokenWaiters.push(resolve);
        });
      }
      try {
        await fulfillJson(route, {
          access_token: RESTORED_ACCESS,
          refresh_token: RESTORED_REFRESH,
          expires_in: 3600,
        });
      } catch {
        // Sign-out aborted the refresh before the response was applied.
      }
      return;
    }

    if (path === "/oauth/revoke") {
      revokeSeen.open();
      await fulfillJson(route, {});
      return;
    }

    if (path === "/_matrix/client/v3/account/whoami") {
      await fulfillJson(route, { user_id: MXID });
      return;
    }

    if (path.startsWith("/_matrix/client/v3/profile/")) {
      await fulfillJson(route, { displayname: "Placeholder Admin" });
      return;
    }

    if (path === "/_synapse/admin/v1/server_version") {
      await fulfillJson(route, { server_version: "1.0.0" });
      return;
    }

    if (path === "/_synapse/admin/v1/rooms") {
      await fulfillJson(route, { rooms: [], offset: 0, total_rooms: 0 });
      return;
    }

    if (path === "/_synapse/ess/version") {
      await fulfillJson(route, { version: null, edition: null });
      return;
    }

    if (path === "/api/admin/v1/version") {
      await fulfillJson(route, { version: "v1.0.0" });
      return;
    }

    if (path === "/api/admin/v1/users") {
      await fulfillJson(route, {
        data: [],
        meta: { count: 0 },
        links: { self: `${HOMESERVER}/api/admin/v1/users` },
      });
      return;
    }

    if (url.hostname === "api.github.com") {
      await fulfillJson(route, {
        html_url: "https://example.test/release",
        name: "placeholder",
        tag_name: "v0.0.0",
        created_at: "2024-01-01T00:00:00Z",
        body: "placeholder",
      });
      return;
    }

    await route.fulfill({ status: 404, body: "unhandled test route" });
  });

  return {
    releaseTokenResponse,
    tokenSeen: tokenSeen.promise,
    revokeSeen: revokeSeen.promise,
    tokenBodies,
    authorizationHeaders,
  };
}

async function openConsole(page: Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(
    (value) => {
      localStorage.setItem("auth", value);
    },
    persistedSession(Date.now() + 60 * 60 * 1000),
  );
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Users" })).toBeVisible();
}

async function expireAccessToken(page: Page): Promise<void> {
  await page.evaluate(
    async ({ server, clientId, accessToken, refreshToken }) => {
      const specifier = "/src/stores/auth.ts";
      const auth: {
        useAuthStore: {
          getState: () => {
            saveCredentials: (
              serverName: string,
              clientId: string,
              accessToken: string,
              refreshToken: string,
              expiresIn: number,
            ) => Promise<void>;
          };
        };
      } = await import(specifier);
      await auth.useAuthStore
        .getState()
        .saveCredentials(server, clientId, accessToken, refreshToken, -120);
    },
    {
      server: SERVER,
      clientId: CLIENT_ID,
      accessToken: INITIAL_ACCESS,
      refreshToken: INITIAL_REFRESH,
    },
  );
}

async function startExpiredRefresh(
  page: Page,
  gates: HomeserverGates,
): Promise<void> {
  await expireAccessToken(page);
  await page.getByRole("link", { name: "Users" }).click();
  await gates.tokenSeen;
  expect(
    gates.tokenBodies.some((body) => body.includes("grant_type=refresh_token")),
  ).toBe(true);
}

async function signOutFromHeader(page: Page): Promise<void> {
  await page.locator("header").getByRole("button").last().click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
}

async function signOutFromErrorPage(page: Page): Promise<void> {
  const logo = page.getByRole("img", { name: "Element Community" });
  for (let click = 0; click < 21; click += 1) {
    await logo.click();
  }
  await page.getByRole("button", { name: "Sign out and reload" }).click();
}

async function storedSession(page: Page): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await page.evaluate(() => localStorage.getItem("auth") ?? "");
    } catch (error) {
      if (attempt === 4) throw error;
      await page
        .waitForLoadState("domcontentloaded")
        .catch((loadError: unknown) => {
          void loadError;
        });
    }
  }
  return "";
}

async function releaseAfterSignOutClearsOrWaits(
  page: Page,
  gates: HomeserverGates,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const stored = await storedSession(page);
    if (!stored.includes(INITIAL_ACCESS)) break;
    await page.waitForTimeout(20);
  }
  gates.releaseTokenResponse();
}

async function waitForStableSession(page: Page): Promise<string> {
  let previous = await storedSession(page);
  let stableSince = Date.now();
  const started = Date.now();
  while (Date.now() - stableSince < 500 && Date.now() - started < 10_000) {
    await page.waitForTimeout(50);
    const stored = await storedSession(page);
    if (stored !== previous) {
      previous = stored;
      stableSince = Date.now();
    }
  }
  return previous;
}

async function assertSignedOutAfterLateRefresh(
  contextPage: Page,
  gates: HomeserverGates,
): Promise<void> {
  await releaseAfterSignOutClearsOrWaits(contextPage, gates);
  const stored = await waitForStableSession(contextPage);

  const fresh = await contextPage.context().newPage();
  const freshGates = await installHomeserver(fresh);
  await fresh.goto("/");

  expect.soft(stored).not.toContain(RESTORED_ACCESS);
  expect.soft(stored).not.toContain(RESTORED_REFRESH);
  await expect.soft(fresh).toHaveURL(/\/login\/?$/);
  expect
    .soft(freshGates.authorizationHeaders)
    .not.toContain(`Bearer ${RESTORED_ACCESS}`);
}

test("sign-out keeps the browser signed out when a refresh is already in flight in that tab", async ({
  page,
}) => {
  const gates = await installHomeserver(page);
  await openConsole(page);
  await startExpiredRefresh(page, gates);
  await signOutFromHeader(page);
  await gates.revokeSeen;
  await assertSignedOutAfterLateRefresh(page, gates);
});

test("sign-out from one tab drops a refresh that is already in flight in another tab", async ({
  page,
}) => {
  const refreshing = page;
  const refreshingGates = await installHomeserver(refreshing);
  await openConsole(refreshing);

  const signingOut = await page.context().newPage();
  const signingOutGates = await installHomeserver(signingOut);
  await openConsole(signingOut);

  await startExpiredRefresh(refreshing, refreshingGates);
  await signOutFromHeader(signingOut);
  await signingOutGates.revokeSeen;
  await assertSignedOutAfterLateRefresh(refreshing, refreshingGates);
});

test("sign-out from the error page drops a refresh that is already in flight in another tab", async ({
  page,
}) => {
  const refreshing = page;
  const refreshingGates = await installHomeserver(refreshing);
  await openConsole(refreshing);

  const signingOut = await page.context().newPage();
  const signingOutGates = await installHomeserver(signingOut);
  await openConsole(signingOut);

  await startExpiredRefresh(refreshing, refreshingGates);
  await signOutFromErrorPage(signingOut);
  await signingOutGates.revokeSeen;
  await assertSignedOutAfterLateRefresh(refreshing, refreshingGates);
});
