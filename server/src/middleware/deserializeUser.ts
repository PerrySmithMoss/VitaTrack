import { MiddlewareFn } from "type-graphql";
import type { Request, Response } from "express";
import { PrismaContext } from "../types/PrismaContext";
import { verifyJwt } from "../utils/jwt";
import { reIssueAccessToken } from "../services/session.service";
import { accessTokenCookieOptions } from "../constants/cookieOptions";

type ReserveRenewal = (userId: string) => Promise<number | null | "invalid">;

export async function deserializeSession(
  req: Request,
  res: Response,
  reserveRenewal?: ReserveRenewal,
): Promise<number | null> {
  const { accessToken, refreshToken } = req.cookies;
  const access = verifyJwt(accessToken, "access");
  if (access.decoded) {
    res.locals.user = access.decoded;
    return null;
  }
  if (accessToken && !access.expired) return null;

  const { decoded: refresh } = verifyJwt(refreshToken, "refresh");
  if (!refresh) return null;

  // The food route admits only verified account IDs before any session reads.
  const renewal = await reserveRenewal?.(refresh.id);
  if (renewal === "invalid") return null;
  if (renewal !== undefined && renewal !== null) return renewal;

  const newAccessToken = await reIssueAccessToken(refresh.session);
  if (newAccessToken) {
    res.setHeader("x-access-token", newAccessToken);
    res.cookie("accessToken", newAccessToken, accessTokenCookieOptions);
  }
  res.locals.user = verifyJwt(newAccessToken, "access").decoded;
  return null;
}

const deserializeUser: MiddlewareFn<PrismaContext> = async ({ context }, next) => {
  await deserializeSession(context.req, context.res);
  return next();
};

export default deserializeUser;
