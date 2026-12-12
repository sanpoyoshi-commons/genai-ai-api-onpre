import { assertAllowedEndpoint, ENDPOINT_REJECTED_MESSAGE, EndpointNotAllowedError, type EndpointPolicy } from '../../lib/exapp/endpointSecurity.js';
import { badRequest } from '../../lib/http/errors.js';
import { getRequestLogger } from '../../middleware/requestContext.js';

/**
 * AI アプリの登録・更新・複製の時に、宛先を呼び出しの時と同じ検査に通す。拒否なら 400 と利用者向けの文言。
 * 先に止めることで、実行の時まで気づけない登録を防ぐ。ログには理由コードとホスト名だけを出す（URL の全体は出さない）。
 */
export function assertRegistrableEndpoint(endpoint: string, policy: EndpointPolicy): void {
  try {
    assertAllowedEndpoint(endpoint, policy);
  } catch (err) {
    if (err instanceof EndpointNotAllowedError) {
      getRequestLogger().warn(
        { event: 'exapp_endpoint_rejected', reason_code: err.code, host: err.host },
        'exapp endpoint rejected on registration',
      );
      throw badRequest(ENDPOINT_REJECTED_MESSAGE);
    }
    throw err;
  }
}
