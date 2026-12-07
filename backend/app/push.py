import asyncio
import base64
import logging
from urllib.parse import urlsplit


def valid_endpoint(endpoint: str) -> bool:
    # Browser push services only; never send requests to arbitrary subscription URLs.
    url = urlsplit(endpoint)
    host = url.hostname or ""
    return (url.scheme == "https" and url.netloc == host and (
        host in {"fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"}
        or host.endswith(".notify.windows.com")
    ))


def push_public_key(database):
    from py_vapid import Vapid
    from cryptography.hazmat.primitives import serialization

    stored = database.get_setting("push_private_key")
    if stored:
        key = Vapid.from_string(stored)
    else:
        key = Vapid()
        key.generate_keys()
        der = key.private_key.private_bytes(
            serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        database.set_setting("push_private_key", base64.urlsafe_b64encode(der).decode())
    public = key.public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    return base64.urlsafe_b64encode(public).decode().rstrip("=")


async def alert_failed_receptions(database, station_id, results):
    latest = sorted(results, key=lambda item: item.get("end") or "", reverse=True)[:3]
    incident_key = f"reception_push_incident:{station_id}"
    if len(latest) < 3 or not all(
        "failed" in {str(item.get(field, "")).lower() for field in ("status", "vetted_status")}
        for item in latest
    ):
        database.set_setting(incident_key, [])
        return
    sent = set(database.get_setting(incident_key, []))
    subscriptions = database.get_setting("push_subscriptions", {})
    if not subscriptions:
        return
    from pywebpush import webpush, WebPushException
    from requests import Session

    class PushSession(Session):
        def request(self, *args, **kwargs):
            kwargs["allow_redirects"] = False
            return super().request(*args, **kwargs)

    def send(subscription):
        with PushSession() as session:
            response = webpush(
                subscription_info=subscription,
                data=f"Station {station_id}: three consecutive receptions failed. Check the receiver and upload connection.",
                vapid_private_key=database_key,
                vapid_claims={"sub": "mailto:admin@localhost.invalid"},
                timeout=10,
                requests_session=session,
            )
            if not 200 <= response.status_code < 300:
                raise RuntimeError("Push service did not accept the notification")

    database_key = database.get_setting("push_private_key")
    gone = []
    for endpoint, subscription in subscriptions.items():
        if endpoint in sent or not valid_endpoint(endpoint):
            continue
        try:
            await asyncio.to_thread(send, subscription)
            sent.add(endpoint)
        except WebPushException as exc:
            if exc.response is not None and exc.response.status_code in {404, 410}:
                gone.append(endpoint)
            else:
                logging.warning("Browser push delivery failed")
        except Exception:
            logging.warning("Browser push delivery failed")
    if gone:
        current = database.get_setting("push_subscriptions", {})
        for endpoint in gone:
            current.pop(endpoint, None)
        database.set_setting("push_subscriptions", current)
    database.set_setting(incident_key, sorted(sent))
