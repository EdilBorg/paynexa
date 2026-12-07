# Configuração do número e-Mola

## Decisão

Guardar o número nacional de nove dígitos no objeto JSONB `user_settings.settings`, sob a chave `emola_number`. A tabela já é criada para cada conta no registo, tem `user_id` como chave primária e é atualizada com `updated_at`; não é necessária migration.

## Limites

O backend aceita apenas `emolaNumber` no payload e valida diretamente `^(86|87)\\d{7}$`; espaços e caracteres de formatação são rejeitados. Nunca aceita um identificador de conta vindo do cliente. `request.user.id` é a única fonte de escopo. O número não é operação, metadata, payload de dispositivo, PIN, OTP ou credencial.

## Fluxo

`Definições → GET /api/users/me/settings → PATCH /api/users/me/settings (CSRF) → userRepository → user_settings.settings.emola_number → resposta com emolaNumber`

O frontend mostra o prefixo `+258` apenas como apresentação. O valor enviado e persistido contém somente os nove dígitos nacionais.

## Validação

Validação de domínio/backend é a autoridade; o frontend repete a regra para feedback imediato. A API devolve `400` para valores ausentes, não numéricos, com comprimento incorreto ou prefixo diferente. Contas não autenticadas recebem `401`; mutações sem CSRF recebem `403`.
