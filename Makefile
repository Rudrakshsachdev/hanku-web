# ============================================================================
#  Hanku — build and deployment entry points.
#
#    make            list every target
#    make preview    serve the site locally
#    make deploy     provision the server and publish
#
#  All configuration lives in config.yml. Ansible does the server work; see
#  deployment/README.md.
# ============================================================================

PLAYBOOK  := deployment/site.yml
PORT      ?= 8000

# Ansible runs from an isolated virtualenv rather than whatever is on PATH.
# A system Ansible paired with an incompatible Jinja2 fails in confusing ways
# (missing filters, "No module named ansible.module_utils.six.moves"), and that
# is not something a deployment should be exposed to.
# Lives under deployment/ because that whole directory is excluded from the
# publish. A venv in the repo root would be rsynced to the web root.
VENV      := deployment/.venv
ANSIBLE   := .venv/bin/ansible-playbook
GALAXY    := $(VENV)/bin/ansible-galaxy
VENV_STAMP := $(VENV)/.installed

# Passed through to ansible-playbook, e.g. make deploy ARGS="-vv"
ARGS      ?=

.DEFAULT_GOAL := help
.PHONY: help build test-js preview preview-stub clean distclean deploy check ping site config tls lint verify install-deps doctor

## ---------------------------------------------------------------- local ----

help:  ## List available targets
	@grep -hE '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
	  | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[1m%-16s\033[0m %s\n", $$1, $$2}'
	@echo
	@echo "  Config: config.yml     Docs: deployment/README.md"

build:  ## Generate the HTML from src/
	python3 build.py

# Node's built-in runner: no npm, no package.json. register-logic.js is an ES
# module with a .js name; --experimental-detect-module lets Node 20 load it as
# one (Node 22 does so by default and accepts the flag).
test-js:  ## Unit-test the registration page's logic (Node 20+)
	node --experimental-detect-module --test tests/js/*.test.mjs

preview: build  ## Build, then serve locally on $(PORT)
	@echo "→ http://localhost:$(PORT)"
	@python3 -m http.server $(PORT)

# The registration page with Google sign-in and the backend stubbed, and a
# panel to pick each answer, so every screen can be seen without either.
STUB_PORT ?= 8080
preview-stub: build  ## Build, then serve /register/ with sign-in and backend stubbed on $(STUB_PORT)
	@python3 tests/preview/stub_server.py $(STUB_PORT)

clean:  ## Remove scratch files. Generated HTML is kept, so rsync stays safe
	@rm -rf tmp/local tmp/shots2 tmp/cmp tmp/mobile
	@find . -path ./.git -prune -o -path ./$(VENV) -prune -o \
	    \( -name '__pycache__' -o -name '*.pyc' -o -name '.DS_Store' \) -print 2>/dev/null \
	    | xargs rm -rf 2>/dev/null || true
	@echo "cleaned scratch — generated HTML kept, so rsync/deploy stays safe"
	@echo "  files at tmp/ root (your zip) are left alone"
	@echo "  deeper: make distclean   removes $(VENV) (~470M) and the generated HTML"

# Deliberately separate from `clean`: this removes the published HTML, so an
# rsync run straight afterwards would mirror an empty site to the web root.
distclean: clean  ## Also remove the venv and generated HTML (run make build after)
	@rm -rf $(VENV)
	@for out in $$(grep -h '^out:' src/pages/*.html src/pages/v2/*.html | sed 's/^out: *//'); do \
	    case "$$out" in \
	        */*) rm -rf "$${out%%/*}" ;; \
	        *)   rm -f  "$$out" ;; \
	    esac; \
	done
	@echo "removed the venv and all generated HTML"
	@echo "  run 'make build' before any rsync; 'make deploy' rebuilds both"

lint: $(VENV_STAMP)  ## Check the playbook and config parse
	@python3 -c "import yaml; yaml.safe_load(open('config.yml'))" && echo "  config.yml    ok"
	@cd deployment && $(ANSIBLE) site.yml --syntax-check >/dev/null 2>&1 && echo "  site.yml      ok"

doctor: $(VENV_STAMP)  ## Report the toolchain versions being used
	@echo "  ansible     $$($(VENV)/bin/ansible --version | head -1)"
	@echo "  python      $$($(VENV)/bin/python --version)"
	@echo "  jinja2      $$($(VENV)/bin/python -c 'import jinja2; print(jinja2.__version__)')"
	@echo "  collections $$($(GALAXY) collection list 2>/dev/null | grep -c posix) posix"
	@echo "  build.py    $$(python3 -c 'import yaml; print("PyYAML", yaml.__version__)')"

## --------------------------------------------------------------- deploy ----

deploy: $(VENV_STAMP) lint  ## Provision the server and publish the site
	@cd deployment && $(ANSIBLE) site.yml $(ARGS)

check: $(VENV_STAMP)  ## Dry run: show what would change, change nothing
	@cd deployment && $(ANSIBLE) site.yml --check --diff $(ARGS)

site: $(VENV_STAMP)  ## Publish content only, skipping all server provisioning
	@cd deployment && $(ANSIBLE) site.yml --tags website $(ARGS)

config: $(VENV_STAMP)  ## Re-render nginx config and reload, skipping the file sync
	@cd deployment && $(ANSIBLE) site.yml --tags nginx,geoip $(ARGS)

tls: $(VENV_STAMP)  ## Obtain or renew the TLS certificate
	@cd deployment && $(ANSIBLE) site.yml --tags certbot $(ARGS)

ping: $(VENV_STAMP)  ## Check the server is reachable and report what is on it
	@cd deployment && $(ANSIBLE) ping.yml $(ARGS)

install-deps: $(VENV_STAMP)  ## Create the Ansible virtualenv and install collections

# Built once, then reused. Delete .venv-ansible to rebuild from scratch.
$(VENV_STAMP):
	@echo "→ creating an isolated Ansible environment in $(VENV)/"
	@python3 -m venv $(VENV)
	@$(VENV)/bin/pip install --quiet --upgrade pip
	@$(VENV)/bin/pip install --quiet -r deployment/requirements.txt
	@$(GALAXY) collection install -r deployment/requirements.yml >/dev/null
	@touch $@
	@echo "→ ready: $$($(VENV)/bin/ansible --version | head -1)"

## --------------------------------------------------------------- verify ----

verify:  ## Probe the live site: pages, payment routing, headers
	@deployment/verify.sh
