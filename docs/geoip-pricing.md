# Country-based payment routing

India sees Razorpay (INR pricing); everyone else sees Stripe (USD). The
decision is made by nginx from the visitor's IP — no JavaScript, no third-party
lookup at request time, and the Razorpay URL is never written into any file a
visitor downloads.

## How a click flows

```
  visitor clicks "Enroll Now"
        |
        v
  GET /pay/intro-to-ai          <- our own site; this is what's in the HTML
        |
        v
  nginx reads the IP, looks up the country in GeoLite2
        |
        +-- country = IN  --> 302 to the Razorpay link
        |
        +-- anything else --> 302 to the Stripe link
            (including unknown, VPN, private IP, stale database, lookup failure)
```

## Why the default is Stripe

Every failure mode lands on `default`, so `default` is always the
**higher-priced** link. A broken lookup makes someone pay full price, which you
can refund. The reverse — handing a US buyer the India price — you cannot
claw back.

Geolocation here is a convenience, not the control. The control is the gateway:
Razorpay declines foreign cards unless International Payments is explicitly
activated, and UPI / netbanking / RuPay all need an Indian bank account. Keep
International Payments **off** in the Razorpay dashboard — that setting is what
actually holds the price boundary.

## Setup

Handled entirely by Ansible — `make deploy` installs the GeoIP2 module, the
DB-IP country database and the monthly refresh job. See
[deployment/README.md](../deployment/README.md).

DB-IP's lite database needs **no account and no licence key** (CC-BY licensed),
which is why it is the default. Country-level accuracy is ample for telling
India from everywhere else.

To use MaxMind GeoLite2 instead, change `geoip.db_path` and `geoip.url_template`
in `config.yml` together, and supply a licence key.

## Changing a payment link

Edit `payments.courses` in `config.yml`, then:

```sh
make config
```

That re-renders the nginx map and reloads. No rebuild, no file sync.

## Behind a proxy or CDN

If anything sits in front of nginx (Cloudflare, a load balancer), `$remote_addr`
is the proxy's IP and **every visitor will look like one country**. Restore the
real client IP first:

```nginx
# http block, before the geoip2 lookup
set_real_ip_from 10.0.0.0/8;     # the proxy's address range
real_ip_header   X-Forwarded-For;
real_ip_recursive on;
```

Only list ranges you control. Trusting `X-Forwarded-For` from the open internet
lets anyone pick their own country by setting a header.

## Testing

```sh
# should return the Stripe link
curl -sI https://hanku.compgeom.com/pay/intro-to-ai | grep -i location
```

To check the India branch, use a VPN with an Indian exit, or temporarily add a
test country to the map and hit it from that country.

Do **not** add a query-parameter override (`?country=IN`) for convenience — it
would let anyone choose the India price.

## Monitoring

Log the country so you can see what visitors are actually being assigned:

```nginx
log_format geo '$remote_addr [$geoip2_country_code] "$request" $status -> $sent_http_location';
access_log /var/log/nginx/access.log geo;
```

Watch for a spike in `[-]` (unknown country) — that usually means the database
is missing or the real-IP setup broke, and everyone is silently being sent to
Stripe.

## Residual leakage

Accept that it is not zero:

- NRIs and returning students with Indian cards or bank accounts can pay the
  India price from anywhere.
- Someone can ask a friend in India to pay for them.

Both are individual favours, not something that scales from a shared link.
Spot-check the card country in Stripe and Razorpay before granting Classroom
access if a payment looks unusual.
