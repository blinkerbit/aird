"""Two-step sign-in and safer password resets in Authentik. Safe to run again.

Run it inside the Authentik container:
    sudo docker exec -i edge-authentik-1 ak shell < deploy/authentik/two_step.py

What it sets up:
- aird-recovery ("Forgot password?"):
  * order 15: refuses to send a reset link unless the account's email is the
    one Aird verified (user attribute ``aird_recovery_verified``);
  * order 25: after the link is opened, asks for the authenticator code (or a
    backup code, or a passkey) when the person has one.
- aird-confirm: Aird runs it from the server to check "is it you?". It asks for
  the authenticator code when the person has one, otherwise their password. It
  has no login stage, so it never signs anyone in.
- aird-two-step-setup: the same check, then add an authenticator app, then make
  backup codes. aird-backup-codes: the same check, then new backup codes.
Nothing here prints secrets.
"""

from authentik.flows.models import (
    Flow,
    FlowAuthenticationRequirement,
    FlowDesignation,
    FlowStageBinding,
    NotConfiguredAction,
)
from authentik.policies.expression.models import ExpressionPolicy
from authentik.policies.models import PolicyBinding
from authentik.stages.authenticator_static.models import AuthenticatorStaticStage
from authentik.stages.authenticator_totp.models import AuthenticatorTOTPStage
from authentik.stages.authenticator_validate.models import AuthenticatorValidateStage, DeviceClasses
from authentik.stages.deny.models import DenyStage
from authentik.stages.identification.models import IdentificationStage
from authentik.stages.password.models import PasswordStage

HAS_CODE = """
from authentik.stages.authenticator_static.models import StaticDevice
from authentik.stages.authenticator_totp.models import TOTPDevice
user = request.user
if not getattr(user, "pk", None):
    return False
return (
    TOTPDevice.objects.filter(user=user, confirmed=True).exists()
    or StaticDevice.objects.filter(user=user, confirmed=True).exists()
)
""".strip()

UNVERIFIED = """
# True stops the reset: the account's email is not the one Aird verified.
if request.context.get("is_restored"):
    return False
user = request.user
if not getattr(user, "pk", None):
    return False  # unknown name: the email stage pretends as before
email = (user.email or "").strip().lower()
verified = str((user.attributes or {}).get("aird_recovery_verified") or "").strip().lower()
return not email or verified != email
""".strip()

DENY_TEXT = (
    "We can't send a reset link for this account because its recovery email "
    "hasn't been verified. If you're still signed in to Aird anywhere, verify it "
    "in Profile > Password and security. Otherwise, ask your Aird admin."
)


def policy(name, expression):
    obj, _ = ExpressionPolicy.objects.update_or_create(name=name, defaults={"expression": expression})
    return obj


def bind(flow, stage, order, *, policy_obj=None, negate=False, runtime=False):
    binding, _ = FlowStageBinding.objects.update_or_create(
        target=flow,
        stage=stage,
        defaults={
            "order": order,
            "evaluate_on_plan": not runtime,
            "re_evaluate_policies": runtime,
        },
    )
    PolicyBinding.objects.filter(target=binding).delete()
    if policy_obj is not None:
        PolicyBinding.objects.create(target=binding, policy=policy_obj, negate=negate, order=0, enabled=True)
    return binding


has_code = policy("aird-has-code-device", HAS_CODE)
unverified = policy("aird-recovery-email-unverified", UNVERIFIED)

# --- Forgot password ---------------------------------------------------------
recovery = Flow.objects.get(slug="aird-recovery")
deny, _ = DenyStage.objects.update_or_create(name="aird-recovery-unverified", defaults={"deny_message": DENY_TEXT})
bind(recovery, deny, 15, policy_obj=unverified, runtime=True)
recovery_mfa, _ = AuthenticatorValidateStage.objects.update_or_create(
    name="aird-recovery-mfa",
    defaults={
        "device_classes": [DeviceClasses.TOTP, DeviceClasses.STATIC, DeviceClasses.WEBAUTHN],
        "not_configured_action": NotConfiguredAction.SKIP,
        "last_auth_threshold": "seconds=0",
    },
)
bind(recovery, recovery_mfa, 25)

# --- Checks Aird runs from the server ---------------------------------------
ident, _ = IdentificationStage.objects.update_or_create(
    name="aird-confirm-identification",
    defaults={
        "user_fields": ["username"],
        "case_insensitive_matching": False,
        "show_matched_user": False,
        "pretend_user_exists": False,
        "password_stage": None,
        "enrollment_flow": None,
        "recovery_flow": None,
        "passwordless_flow": None,
    },
)
default_password = PasswordStage.objects.get(name="default-authentication-password")
password, _ = PasswordStage.objects.update_or_create(
    name="aird-confirm-password",
    defaults={"backends": default_password.backends, "failed_attempts_before_cancel": 5},
)
code, _ = AuthenticatorValidateStage.objects.update_or_create(
    name="aird-confirm-code",
    defaults={
        "device_classes": [DeviceClasses.TOTP, DeviceClasses.STATIC],
        "not_configured_action": NotConfiguredAction.DENY,
        "last_auth_threshold": "seconds=0",
    },
)
totp, _ = AuthenticatorTOTPStage.objects.update_or_create(
    name="aird-totp-setup", defaults={"digits": 6, "friendly_name": "Authenticator app"}
)
backup, _ = AuthenticatorStaticStage.objects.update_or_create(
    name="aird-backup-codes",
    defaults={"token_count": 10, "token_length": 8, "friendly_name": "Backup codes"},
)


def check_flow(slug, title, extra=()):
    flow, _ = Flow.objects.update_or_create(
        slug=slug,
        defaults={
            "name": title,
            "title": title,
            "designation": FlowDesignation.AUTHENTICATION,
            "authentication": FlowAuthenticationRequirement.NONE,
        },
    )
    keep = {ident.pk, password.pk, code.pk, *(stage.pk for stage, _order in extra)}
    FlowStageBinding.objects.filter(target=flow).exclude(stage__pk__in=keep).delete()
    bind(flow, ident, 10)
    bind(flow, password, 20, policy_obj=has_code, negate=True, runtime=True)
    bind(flow, code, 30, policy_obj=has_code, runtime=True)
    for stage, order in extra:
        bind(flow, stage, order)
    return flow


check_flow("aird-confirm", "Confirm it's you")
check_flow("aird-two-step-setup", "Set up two-step sign-in", [(totp, 40), (backup, 50)])
check_flow("aird-backup-codes", "New backup codes", [(backup, 40)])

# Emails already proved: the invite asked for a code sent to that address.
from authentik.core.models import User
from authentik.stages.authenticator_email.models import EmailDevice

marked = 0
for user in User.objects.filter(is_active=True).exclude(email=""):
    email = user.email.strip().lower()
    attrs = user.attributes or {}
    if attrs.get("aird_recovery_verified"):
        continue
    if EmailDevice.objects.filter(user=user, email__iexact=email, confirmed=True).exists():
        attrs["aird_recovery_verified"] = email
        user.attributes = attrs
        user.save(update_fields=["attributes"])
        marked += 1
print("emails marked verified from invites:", marked)

for slug in ("aird-recovery", "aird-confirm", "aird-two-step-setup", "aird-backup-codes"):
    flow = Flow.objects.get(slug=slug)
    stages = [
        f"{b.order}:{b.stage.name}" for b in FlowStageBinding.objects.filter(target=flow).order_by("order")
    ]
    print(slug, "->", ", ".join(stages))
