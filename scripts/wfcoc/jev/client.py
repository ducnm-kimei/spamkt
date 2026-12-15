"""Bounded TypeSafe Choice boundary; no workflow execution privileges."""
import json
import math
import os
import re
import stat
from urllib import error, request


class JevError(ValueError):
    pass


def configured_key():
    key = os.environ.get("TYPESAFE_API_KEY", "")
    if key:
        return key

    path = os.environ.get("TYPESAFE_API_KEY_FILE", "")
    if not path:
        raise JevError("TYPESAFE_API_KEY is not configured")
    try:
        info = os.stat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise JevError("private key file must be a mode 0600 regular file")
        if info.st_size > 4096:
            raise JevError("private key file is too large")
        with open(path, encoding="utf-8") as stream:
            contents = stream.read()
    except JevError:
        raise
    except (OSError, UnicodeError) as exc:
        raise JevError("private key file is unavailable") from exc

    match = re.fullmatch(
        r"export[ \t]+TYPESAFE_API_KEY[ \t]*=[ \t]*(['\"])([^\\\r\n]*)\1[ \t]*\n?",
        contents,
    )
    if not match or not match.group(2):
        raise JevError("private key file must contain one quoted key assignment")
    return match.group(2)


class Client:
    def __init__(self, key=None, transport=None, model="jev-latest", timeout=15):
        self.key, self.transport, self.model, self.timeout = key, transport, model, timeout

    def choose(self, state, options, instructions):
        if not isinstance(options, dict) or not 1 <= len(options) <= 254 or "ABSTAIN" in options:
            raise JevError("provide 1..254 legal choices; ABSTAIN is reserved")
        if any(not isinstance(k, str) or not k or not isinstance(v, str) for k, v in options.items()):
            raise JevError("choice IDs and criteria must be strings")
        if len(options) == 1:
            return {"source": "rule", "choice": next(iter(options)), "usage": None,
                    "model": None, "confidence": None, "probabilities": {}}
        criteria = {**options, "ABSTAIN": "Insufficient evidence; use the existing safe workflow route."}
        payload = {"model": self.model, "state": state, "questions": {"decision": {
            "type": "choice", "instructions": instructions, "criteria": criteria}}}
        try:
            encoded = json.dumps(payload, allow_nan=False).encode()
            if len(encoded) > 65536:
                raise JevError("decision snapshot exceeds 64 KB; provide a bounded brief")
            value = self.transport(payload) if self.transport else self._post(encoded)
            answer = value["answers"]["decision"]
            choice, confidence = answer["choice"], answer["confidence"]
            probabilities, usage = answer["probabilities"], value["usage"]
            if (answer["type"] != "choice" or choice not in criteria
                    or not probability(confidence) or set(probabilities) != set(criteria)
                    or not all(probability(v) for v in probabilities.values())
                    or abs(sum(probabilities.values()) - 1) > 0.02
                    or not isinstance(value["model"], str) or not value["model"]
                    or any(type(usage[k]) is not int or usage[k] < 0 for k in ("input_tokens", "output_tokens"))):
                raise JevError("invalid typed Jev decision")
            return {"source": "jev", "choice": choice, "model": value["model"],
                    "confidence": confidence, "probabilities": probabilities,
                    "usage": {k: usage[k] for k in ("input_tokens", "output_tokens")}}
        except JevError:
            raise
        except (KeyError, TypeError, ValueError, OSError) as exc:
            raise JevError("Jev response unavailable or invalid; use deterministic fallback") from exc

    def _post(self, body):
        if self.key is not None:
            if not self.key:
                raise JevError("TYPESAFE_API_KEY is not configured")
            key = self.key
        else:
            key = configured_key()

        class NoRedirect(request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None

        req = request.Request("https://api.typesafe.ai/v1/systemone", data=body,
                              headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
        try:
            # No automatic POST retries: timeouts may already have consumed paid input.
            with request.build_opener(NoRedirect).open(req, timeout=min(max(self.timeout, 1), 30)) as stream:
                result = stream.read(1024 * 1024 + 1)
            if len(result) > 1024 * 1024:
                raise JevError("Jev response exceeds the size limit")
            return json.loads(result)
        except (error.URLError, OSError, ValueError) as exc:
            raise JevError("Jev request failed; use deterministic fallback") from exc


def probability(value):
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 1
