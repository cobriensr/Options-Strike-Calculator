# ML Pipeline Runner
# Usage: cd ml && make all

# A venv keeps its interpreter in Scripts/ on Windows and bin/ elsewhere.
ifeq ($(OS),Windows_NT)
VENV_BIN := Scripts
else
VENV_BIN := bin
endif
PYTHON ?= .venv/$(VENV_BIN)/python

.PHONY: all eda cluster visualize health milestone early pin-cache pin nope flow lint format test test-cov test-html review clean help

all: health eda cluster visualize early pin nope flow ## Run full analysis pipeline

eda: ## Run exploratory data analysis
	$(PYTHON) src/eda.py

cluster: ## Run clustering analysis with plots
	$(PYTHON) src/clustering.py --plot

visualize: ## Generate all visualization plots
	$(PYTHON) src/visualize.py

health: ## Check pipeline health (data freshness, completeness)
	-$(PYTHON) src/health.py

milestone: ## Check data milestones and suggest next actions
	$(PYTHON) src/milestone_check.py

early: ## Run Phase 2 early feasibility experiment
	$(PYTHON) src/phase2_early.py

early-shap: ## Run Phase 2 early experiment with SHAP plots
	$(PYTHON) src/phase2_early.py --shap

pin-cache: ## Fill the SPXW 0DTE open-interest cache from Unusual Whales (not 08:30-15:00 CT)
	$(PYTHON) src/pin_0dte_cache.py

pin: pin-cache ## Run settlement pin risk / gamma correlation analysis, with plots
	$(PYTHON) src/pin_analysis.py --plot

nope: ## Run NOPE EDA (directional, agreement, regime plots)
	$(PYTHON) src/nope_eda.py

flow: ## Run flow EDA (distributions, time-of-day, directional, returns)
	$(PYTHON) src/flow_eda.py

lint: ## Check and auto-fix code quality (ruff lint + format)
	$(PYTHON) -m ruff check --fix src/ tests/
	$(PYTHON) -m ruff format .

format: ## Auto-fix formatting and lint issues
	$(PYTHON) -m ruff check --fix src/ tests/
	$(PYTHON) -m ruff format .

review: lint test-cov ## Full quality gate: lint + tests + coverage

test: ## Run unit tests
	$(PYTHON) -m pytest -v

test-cov: ## Run tests with coverage report
	$(PYTHON) -m pytest --cov --cov-report=term-missing --cov-fail-under=70 -v

test-html: ## Run tests with HTML coverage report
	$(PYTHON) -m pytest --cov --cov-report=html --cov-report=term-missing --cov-fail-under=70 -v
	@echo "Open ml/htmlcov/index.html to view report"

full: health all milestone ## Run everything: health + analysis + milestones

clean: ## Remove generated plots
	rm -f plots/*.png

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  %-14s %s\n", $$1, $$2}'
