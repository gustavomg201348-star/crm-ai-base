import assert from "node:assert/strict";
import test from "node:test";
import {
  getBrazilianWhatsappPhoneCandidates,
  normalizeBrazilianPhoneForIdentity
} from "./phone-normalization.service";

test("mantem normalizacao canonica estrita para numeros 8 e 9 digitos", () => {
  assert.equal(
    normalizeBrazilianPhoneForIdentity("557381208676").normalizedPhone,
    "557381208676"
  );
  assert.equal(
    normalizeBrazilianPhoneForIdentity("5573981208676").normalizedPhone,
    "5573981208676"
  );
});

test("gera candidato brasileiro controlado de 8 para 9 digitos locais", () => {
  assert.deepEqual(getBrazilianWhatsappPhoneCandidates("557381208676"), {
    exact: "557381208676",
    alternate: "5573981208676"
  });
});

test("gera candidato brasileiro controlado de 9 para 8 digitos locais", () => {
  assert.deepEqual(getBrazilianWhatsappPhoneCandidates("5573981208676"), {
    exact: "5573981208676",
    alternate: "557381208676"
  });
});

test("nao gera candidato para numero local de 9 digitos que nao comeca com 9", () => {
  assert.deepEqual(getBrazilianWhatsappPhoneCandidates("5511812345678"), {
    exact: "5511812345678",
    alternate: null
  });
});

test("nao gera candidato para numero nao brasileiro ou invalido", () => {
  assert.deepEqual(getBrazilianWhatsappPhoneCandidates("+1 212 555 0199"), {
    exact: null,
    alternate: null
  });
  assert.deepEqual(getBrazilianWhatsappPhoneCandidates("12345"), {
    exact: null,
    alternate: null
  });
});


test("preserva convencao nacional sem prefixo e aceita DDI brasileiro explicito", () => {
  assert.equal(normalizeBrazilianPhoneForIdentity("12125550199").normalizedPhone, "5512125550199");
  assert.equal(normalizeBrazilianPhoneForIdentity("(12) 99812-0867").normalizedPhone, "5512998120867");
  assert.deepEqual(getBrazilianWhatsappPhoneCandidates("+55 73 98120-8676"), {
    exact: "5573981208676", alternate: "557381208676"
  });
});

test("nao reinterpreta DDI explicito incompleto nem internacional de 10 digitos", () => {
  for (const phone of ["+55 123456789", "+44 12345678", "+1 212 555 0199"]) {
    assert.equal(normalizeBrazilianPhoneForIdentity(phone).reason, "INTERNATIONAL_UNSUPPORTED");
    assert.deepEqual(getBrazilianWhatsappPhoneCandidates(phone), { exact: null, alternate: null });
  }
});
