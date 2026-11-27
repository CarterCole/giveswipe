#!/usr/bin/env python3
"""Serve GiveSwipe at its own hostname by putting CloudFront in front of a Tailscale Funnel.

Funnel only serves its own <machine>.<tailnet>.ts.net name, and its certificate only matches
that name, so a DNS CNAME to it would give browsers a certificate error. CloudFront terminates
TLS for the custom hostname with an existing ACM certificate (a wildcard one is reused) and
forwards to the Funnel over HTTPS.

    python3 deploy/cloudfront_front.py giveswipe.example.org machine.tailnet.ts.net --port 8443
    python3 deploy/cloudfront_front.py ... --origin-path /giveswipe   # the Funnel serves it under a path
    python3 deploy/cloudfront_front.py ... --dns       # also point the hostname at it
    python3 deploy/cloudfront_front.py ... --dry-run   # print the plan, change nothing

Safe to re-run: an existing distribution for the hostname is reused as it is, so a different
origin, port or path on a later run changes nothing. Create the distribution first, confirm
the origin works through its *.cloudfront.net name, then re-run with --dns so the public name
only resolves once everything behind it works.

Nothing is cached (the API answers per donor and the pages are small) and every viewer
header, cookie and query string is forwarded except Host, which CloudFront sets to the origin
so the Funnel can route the request. Needs read access to ACM and Route 53, plus CloudFront
create/read and Route 53 record changes; it uses the default AWS credentials.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time

ACM_REGION = "us-east-1"  # CloudFront only reads certificates from here
CLOUDFRONT_HOSTED_ZONE_ID = "Z2FDTNDATAQYW2"  # constant for every CloudFront alias target
CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"  # AWS managed cache policy
ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac"  # AWS managed origin request policy


class Fail(Exception):
    pass


def aws(*args: str, region: str | None = None):
    cmd = ["aws", *args, "--output", "json"] + (["--region", region] if region else [])
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise Fail(f"aws {' '.join(args[:3])}... failed:\n{proc.stderr.strip()}")
    return json.loads(proc.stdout) if proc.stdout.strip() else None


def log(step: str, msg: str) -> None:
    print(f"  {step:<5} {msg}", flush=True)


def clean_origin_path(path: str) -> str:
    """CloudFront takes no path, or one that starts with a slash and does not end with one."""
    path = path.strip().rstrip("/")
    if path and not path.startswith("/"):
        raise Fail(f"--origin-path must start with a slash, e.g. /giveswipe (got {path!r})")
    return path


def find_zone(host: str) -> str:
    best = None
    for z in aws("route53", "list-hosted-zones")["HostedZones"]:
        name = z["Name"].rstrip(".")
        if not z["Config"].get("PrivateZone") and (host == name or host.endswith("." + name)):
            if best is None or len(name) > len(best[1]):
                best = (z["Id"].split("/")[-1], name)
    if not best:
        raise Fail(f"no public Route 53 hosted zone covers {host}")
    return best[0]


def find_certificate(host: str) -> str:
    """An ISSUED certificate whose names cover the host (exact or one-level wildcard)."""
    for cert in aws("acm", "list-certificates", region=ACM_REGION)["CertificateSummaryList"]:
        if cert.get("Status") != "ISSUED":
            continue
        detail = aws("acm", "describe-certificate", "--certificate-arn", cert["CertificateArn"],
                     region=ACM_REGION)["Certificate"]
        for name in detail.get("SubjectAlternativeNames", []):
            if name == host or (
                name.startswith("*.") and host.endswith(name[1:]) and host.count(".") == name.count(".")
            ):
                return cert["CertificateArn"]
    raise Fail(f"no ISSUED ACM certificate in {ACM_REGION} covers {host}; request one first")


def find_distribution(host: str) -> dict | None:
    for d in aws("cloudfront", "list-distributions")["DistributionList"].get("Items", []):
        if host in d.get("Aliases", {}).get("Items", []):
            return d
    return None


def distribution_config(host: str, origin: str, port: int, cert_arn: str, origin_path: str = "") -> dict:
    methods = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    return {
        "CallerReference": f"{host}-{int(time.time())}",
        "Aliases": {"Quantity": 1, "Items": [host]},
        "Origins": {"Quantity": 1, "Items": [{
            "Id": "funnel",
            "DomainName": origin,
            "OriginPath": origin_path,
            "CustomHeaders": {"Quantity": 0},
            "CustomOriginConfig": {
                "HTTPPort": 80,
                "HTTPSPort": port,
                "OriginProtocolPolicy": "https-only",
                "OriginSslProtocols": {"Quantity": 1, "Items": ["TLSv1.2"]},
                "OriginReadTimeout": 60,
                "OriginKeepaliveTimeout": 5,
            },
            "ConnectionAttempts": 3,
            "ConnectionTimeout": 10,
        }]},
        "DefaultCacheBehavior": {
            "TargetOriginId": "funnel",
            "ViewerProtocolPolicy": "redirect-to-https",
            "AllowedMethods": {"Quantity": len(methods), "Items": methods,
                               "CachedMethods": {"Quantity": 2, "Items": ["GET", "HEAD"]}},
            "Compress": True,
            "CachePolicyId": CACHING_DISABLED,
            "OriginRequestPolicyId": ALL_VIEWER_EXCEPT_HOST,
        },
        "Comment": f"{host} -> Tailscale Funnel {origin}:{port}{origin_path}",
        "Enabled": True,
        "PriceClass": "PriceClass_100",
        "HttpVersion": "http2",
        "IsIPV6Enabled": True,
        "ViewerCertificate": {
            "ACMCertificateArn": cert_arn,
            "SSLSupportMethod": "sni-only",
            "MinimumProtocolVersion": "TLSv1.2_2021",
            "CloudFrontDefaultCertificate": False,
        },
    }


def ensure_distribution(host: str, origin: str, port: int, cert_arn: str, dry: bool,
                        origin_path: str = "") -> dict:
    found = find_distribution(host)
    if found:
        log("cdn", f"reusing distribution {found['Id']} ({found['DomainName']})")
        first = (found.get("Origins", {}).get("Items") or [{}])[0]
        have = (f"{first.get('DomainName')}:{first.get('CustomOriginConfig', {}).get('HTTPSPort')}"
                f"{first.get('OriginPath', '')}")
        if have != f"{origin}:{port}{origin_path}":
            log("cdn", f"note: its origin is {have}; this script does not change an existing distribution")
        return found
    if dry:
        log("cdn", f"would create a distribution for {host} with origin {origin}:{port}{origin_path}")
        return {"Id": "DRYRUN", "DomainName": "dryrun.cloudfront.net"}
    try:
        dist = aws("cloudfront", "create-distribution", "--distribution-config",
                   json.dumps(distribution_config(host, origin, port, cert_arn, origin_path)))["Distribution"]
    except Fail as exc:
        if "must be verified" in str(exc):
            raise Fail("CloudFront will not create new distributions until AWS verifies this account "
                       "(an account-level hold, not an IAM problem). Open an AWS Support case under "
                       f"Account and billing -> Account verification.\n{exc}") from None
        raise
    log("cdn", f"created {dist['Id']} ({dist['DomainName']})")
    return dist


def wait_for_deployed(dist_id: str) -> None:
    log("cdn", "waiting for the distribution to deploy (~5 min the first time)")
    for _ in range(80):
        if aws("cloudfront", "get-distribution", "--id", dist_id)["Distribution"]["Status"] == "Deployed":
            log("cdn", "deployed")
            return
        time.sleep(15)
    log("cdn", "still deploying; it will finish on its own")


def point_dns(host: str, zone_id: str, dist_domain: str, dry: bool) -> None:
    if dry:
        log("dns", f"would point {host} at {dist_domain} (A + AAAA alias)")
        return
    changes = [{"Action": "UPSERT", "ResourceRecordSet": {
        "Name": f"{host}.", "Type": rtype,
        "AliasTarget": {"HostedZoneId": CLOUDFRONT_HOSTED_ZONE_ID, "DNSName": dist_domain,
                        "EvaluateTargetHealth": False}}} for rtype in ("A", "AAAA")]
    aws("route53", "change-resource-record-sets", "--hosted-zone-id", zone_id,
        "--change-batch", json.dumps({"Changes": changes}))
    log("dns", f"{host} -> {dist_domain} (A + AAAA alias)")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("host", help="public hostname, e.g. giveswipe.example.org")
    ap.add_argument("origin", help="the Funnel hostname, e.g. machine.tailnet.ts.net")
    ap.add_argument("--port", type=int, default=443, help="Funnel HTTPS port (443, 8443 or 10000)")
    ap.add_argument("--origin-path", default="",
                    help="path the Funnel serves the app under, e.g. /giveswipe (default: none)")
    ap.add_argument("--dns", action="store_true", help="also point the hostname at the distribution")
    ap.add_argument("--no-wait", action="store_true", help="do not wait for the distribution to deploy")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    try:
        origin_path = clean_origin_path(args.origin_path)
        print(f"{args.host} -> https://{args.origin}:{args.port}{origin_path}"
              + ("  [dry run]" if args.dry_run else ""))
        zone_id = find_zone(args.host)
        log("zone", zone_id)
        cert_arn = find_certificate(args.host)
        log("cert", cert_arn.split("/")[-1])
        dist = ensure_distribution(args.host, args.origin, args.port, cert_arn, args.dry_run, origin_path)
        if not args.dry_run and not args.no_wait:
            wait_for_deployed(dist["Id"])
        if args.dns:
            point_dns(args.host, zone_id, dist["DomainName"], args.dry_run)
        else:
            log("dns", f"not changed (re-run with --dns once https://{dist['DomainName']}/api/health works)")
        return 0
    except Fail as exc:
        print(f"\nFAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
