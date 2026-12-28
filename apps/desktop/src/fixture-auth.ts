import { randomUUID } from "node:crypto";

import { exportJWK, generateKeyPair, SignJWT } from "jose";

export const FIXTURE_TEAM_DOMAIN = "surety-fixture.invalid";
export const FIXTURE_ISSUER = `https://${FIXTURE_TEAM_DOMAIN}`;

export interface FixtureAuth {
	audience: string;
	jwks: string;
	sign(): Promise<string>;
}

/**
 * Local identity provider mirroring the fixture RS256 issuer used by the
 * existing development launcher. Keys live only for the process lifetime.
 */
export async function createFixtureAuth(): Promise<FixtureAuth> {
	const audience = randomUUID();
	const { privateKey, publicKey } = await generateKeyPair("RS256");
	const jwk = await exportJWK(publicKey);
	const jwks = JSON.stringify({ keys: [jwk] });
	async function sign(): Promise<string> {
		return new SignJWT({ email: "demo@example.invalid" })
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(FIXTURE_ISSUER)
			.setAudience(audience)
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(privateKey);
	}
	return { audience, jwks, sign };
}
