import http.client, json, os, ssl, sys
from pathlib import Path
from time import monotonic, sleep

def request(method, tls=None):
    cls = http.client.HTTPSConnection if tls else http.client.HTTPConnection
    args = {"context": tls} if tls else {}
    connection = cls("localhost" if tls else "127.0.0.1", 2121 if tls else 3321, timeout=1.8, **args)
    try:
        connection.request("POST", "/"+method, "{}", {"Content-Type":"application/json","Origin":"http://127.0.0.1:7171","Originator":"http://127.0.0.1:7171"})
        response=connection.getresponse()
        return response.status, json.loads(response.read(4096))
    finally:
        connection.close()

cert=Path.home()/"Library/Application Support/app.user.wallet/certificates/metanet-localhost.pem"
deadline=monotonic()+45
last="startup"
while monotonic()<deadline:
    try:
        status,version=request("getVersion")
        assert status==200 and version.get("version")=="wallet-brc100-1.0.0", "version"
        status,auth=request("isAuthenticated")
        assert status==200 and auth.get("authenticated") is False, "fresh account"
        # Only the real frontend listener supplies this documented route contract; the native unready fallback is 503.
        status,unknown=request("notARealWalletCall")
        assert status==404 and unknown.get("code")=="UNKNOWN_WALLET_PATH", "frontend not ready"
        local_tls=ssl.create_default_context(cafile=str(cert))
        status,version=request("getVersion",local_tls)
        assert status==200 and version.get("version")=="wallet-brc100-1.0.0", "TLS version"
        print("HTTP and CA-verified HTTPS served the wallet version, fresh authentication status was false, and the frontend handled the unknown route.")
        sys.exit(0)
    except Exception as err:
        last=str(err)[:110] if isinstance(err,AssertionError) else type(err).__name__
        sleep(0.45)
raise SystemExit("The installed wallet did not satisfy the bridge smoke within 45 seconds: "+last)
