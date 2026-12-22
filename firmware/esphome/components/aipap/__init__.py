"""ESPHome component for the AIPAP device profile 0.2 (docs/DEVICES.md), feeder only."""

import re

import esphome.codegen as cg
from esphome import pins
from esphome.components import binary_sensor, output, time as time_
import esphome.config_validation as cv
from esphome.const import CONF_ID, CONF_MODEL, CONF_TIME_ID
from esphome.core import CORE
import esphome.final_validate as fv

AUTO_LOAD = ["json"]
DEPENDENCIES = ["time"]

CONF_DEVICE_ID = "device_id"
CONF_MANUFACTURER = "manufacturer"
CONF_MOTOR_OUTPUT = "motor_output"
CONF_MOTOR_DIRECTION_OUTPUT = "motor_direction_output"
CONF_DISPENSE_SENSOR = "dispense_sensor"
CONF_FOOD_LOW_SENSOR = "food_low_sensor"
CONF_STEP_G = "step_g"
CONF_CEILING = "ceiling"
CONF_PORTION_MAX_G = "portion_max_g"
CONF_DAILY_MAX_G = "daily_max_g"
CONF_SCHEDULE_MAX_ENTRIES = "schedule_max_entries"
CONF_BUTTON_PORTION_G = "button_portion_g"
CONF_PULSE_TIMEOUT = "pulse_timeout"

FIRMWARE_NAME = "aipap-esphome"
FIRMWARE_VERSION = "0.1.0"

aipap_ns = cg.esphome_ns.namespace("aipap")
AipapComponent = aipap_ns.class_("AipapComponent", cg.Component)

grams = cv.int_range(min=1, max=65535)


def _device_id(value):
    value = cv.string_strict(value)
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", value):
        raise cv.Invalid("device_id is 8 to 64 characters of A-Z a-z 0-9 _ -")
    return value


def _ceiling(config):
    ceiling = config[CONF_CEILING]
    if ceiling[CONF_PORTION_MAX_G] > ceiling[CONF_DAILY_MAX_G]:
        raise cv.Invalid("ceiling: portion_max_g is greater than daily_max_g")
    if config[CONF_STEP_G] > ceiling[CONF_PORTION_MAX_G]:
        raise cv.Invalid("step_g is greater than the portion ceiling")
    return config


CONFIG_SCHEMA = cv.All(
    cv.Schema(
        {
            cv.GenerateID(): cv.declare_id(AipapComponent),
            cv.Required(CONF_DEVICE_ID): _device_id,
            cv.Optional(CONF_MANUFACTURER, default=""): cv.All(
                cv.string, cv.Length(max=64)
            ),
            cv.Optional(CONF_MODEL, default=""): cv.All(cv.string, cv.Length(max=64)),
            cv.Required(CONF_TIME_ID): cv.use_id(time_.RealTimeClock),
            cv.Required(CONF_MOTOR_OUTPUT): cv.use_id(output.BinaryOutput),
            cv.Optional(CONF_MOTOR_DIRECTION_OUTPUT): cv.use_id(output.BinaryOutput),
            cv.Required(CONF_DISPENSE_SENSOR): cv.use_id(binary_sensor.BinarySensor),
            cv.Optional(CONF_FOOD_LOW_SENSOR): cv.use_id(binary_sensor.BinarySensor),
            cv.Required(CONF_STEP_G): grams,
            cv.Required(CONF_CEILING): cv.Schema(
                {
                    cv.Required(CONF_PORTION_MAX_G): grams,
                    cv.Required(CONF_DAILY_MAX_G): grams,
                }
            ),
            cv.Optional(CONF_SCHEDULE_MAX_ENTRIES, default=8): cv.int_range(
                min=1, max=16
            ),
            cv.Optional(CONF_BUTTON_PORTION_G, default=10): grams,
            cv.Optional(
                CONF_PULSE_TIMEOUT, default="5s"
            ): cv.positive_time_period_milliseconds,
        }
    ).extend(cv.COMPONENT_SCHEMA),
    cv.only_on(["esp32", "host"]),
    _ceiling,
)


def _check_motor_output(config, full, key):
    """The safety timer switches the motor outside the main loop, so no bus may be needed."""
    motor = config[key]
    for block in full.get("output", []):
        if block[CONF_ID] != motor:
            continue
        pin = block.get("pin", {})
        if (
            block["platform"] == "gpio"
            and "power_supply" not in block
            and not any(k in pin for k in pins.PIN_SCHEMA_REGISTRY if k != "esp32")
        ):
            return
    raise cv.Invalid(
        f"{key} must be a gpio output on a pin of the ESP32, without power_supply"
    )


def _final_validate(config):
    """Refuse a configuration that breaks the transport rules of the profile."""
    if CORE.is_host:
        # ESPHome has no MQTT client on host: the logic runs there without a broker.
        return config
    full = fv.full_config.get()
    for key in (CONF_MOTOR_OUTPUT, CONF_MOTOR_DIRECTION_OUTPUT):
        if key in config:
            _check_motor_output(config, full, key)
    mqtt = full.get("mqtt")
    if mqtt is None:
        raise cv.Invalid("aipap needs the mqtt component")
    device_id = config[CONF_DEVICE_ID]
    problems = []
    if not mqtt.get("certificate_authority"):
        problems.append("mqtt: set certificate_authority (TLS is required)")
    if mqtt.get("skip_cert_cn_check") or mqtt.get("verify_ssl") is False:
        problems.append("mqtt: certificate verification must stay on")
    if mqtt.get("client_id") != device_id:
        problems.append("mqtt: client_id must be the device_id")
    if mqtt.get("username") not in ("", device_id):
        problems.append("mqtt: username must be the device_id or empty")
    if not mqtt.get("clean_session"):
        problems.append("mqtt: set clean_session: true")
    if mqtt.get("discovery"):
        problems.append("mqtt: set discovery: false")
    if mqtt.get("topic_prefix"):
        problems.append("mqtt: set topic_prefix: null")
    if mqtt.get("log_topic"):
        problems.append("mqtt: set log_topic: null")
    for name in ("mqtt", "wifi", "api"):
        block = full.get(name)
        if block is not None and str(block.get("reboot_timeout", "0s")) != "0s":
            # A reboot without a network would only interrupt the schedule.
            problems.append(f"{name}: set reboot_timeout: 0s")
    if problems:
        raise cv.Invalid("\n".join(problems))
    return config


FINAL_VALIDATE_SCHEMA = _final_validate


async def to_code(config):
    var = cg.new_Pvariable(config[CONF_ID])
    await cg.register_component(var, config)

    cg.add(var.set_device_id(config[CONF_DEVICE_ID]))
    cg.add(var.set_model(config[CONF_MANUFACTURER], config[CONF_MODEL]))
    cg.add(var.set_firmware(FIRMWARE_NAME, FIRMWARE_VERSION))
    cg.add(var.set_step_default(config[CONF_STEP_G]))
    ceiling = config[CONF_CEILING]
    cg.add(var.set_ceiling(ceiling[CONF_PORTION_MAX_G], ceiling[CONF_DAILY_MAX_G]))
    cg.add(var.set_schedule_max_entries(config[CONF_SCHEDULE_MAX_ENTRIES]))
    cg.add(var.set_button_portion_g(config[CONF_BUTTON_PORTION_G]))
    cg.add(var.set_pulse_timeout(config[CONF_PULSE_TIMEOUT]))

    cg.add(var.set_time(await cg.get_variable(config[CONF_TIME_ID])))
    cg.add(var.set_motor_output(await cg.get_variable(config[CONF_MOTOR_OUTPUT])))
    if CONF_MOTOR_DIRECTION_OUTPUT in config:
        direction = await cg.get_variable(config[CONF_MOTOR_DIRECTION_OUTPUT])
        cg.add(var.set_motor_direction_output(direction))
    cg.add(var.set_dispense_sensor(await cg.get_variable(config[CONF_DISPENSE_SENSOR])))
    if CONF_FOOD_LOW_SENSOR in config:
        sensor = await cg.get_variable(config[CONF_FOOD_LOW_SENSOR])
        cg.add(var.set_food_low_sensor(sensor))
