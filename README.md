# Motor de disponibilidade de agenda

API que responde quais horários de um profissional podem ser marcados, explica por que os outros
não podem e marca consultas sem deixar dois pacientes com o mesmo horário.

**Stack:** Bun, Hono (RPC tipado e OpenAPI), PostgreSQL com Drizzle, BullMQ com Redis.

## Como rodar

Requisitos: [Bun](https://bun.sh) e Docker.

```bash
cp .env.example .env
docker compose up -d --wait
bun install
bun run db:migrate
bun run db:seed
bun run dev
```

A API sobe em <http://localhost:3000>, com a documentação interativa em
[`/docs`](http://localhost:3000/docs) e o OpenAPI em `/openapi.json`.

Os lembretes são enviados por um processo separado, com `bun run worker`. O envio é simulado:
a mensagem aparece no log em vez de ir para o WhatsApp.

## Rotas

| Rota | O que faz |
| --- | --- |
| `GET /professionals/:id/availability?from&to` | Horários livres por dia, no fuso da clínica |
| `POST /appointments` | Marca uma consulta, ou recusa com o motivo |
| `POST /appointments/overbookings` | Encaixe: marca fora das regras e registra quem autorizou |
| `DELETE /appointments/:id` | Cancela e libera o horário |

Parâmetros opcionais da disponibilidade:

- `serviceId`: usa a duração do serviço em vez da padrão do profissional
- `includeUnavailable=true`: devolve também os horários ocupados, cada um com seus motivos

### Exemplos

O seed cria a Clínica Aurora (`America/Sao_Paulo`, antecedência de 120 min, horizonte de 90 dias):

| | ID | Duração |
| --- | --- | --- |
| Dra. Ana Prado | `00000000-0000-4000-8000-000000000011` | 30 min |
| Dr. Bruno Reis | `00000000-0000-4000-8000-000000000012` | 45 min |
| Serviço: consulta | `00000000-0000-4000-8000-000000000021` | 30 min |
| Serviço: retorno | `00000000-0000-4000-8000-000000000022` | 15 min |
| Serviço: procedimento | `00000000-0000-4000-8000-000000000023` | 60 min |

As datas abaixo precisam estar no futuro e dentro do horizonte. Ajuste-as se for o caso.

```bash
curl "http://localhost:3000/professionals/00000000-0000-4000-8000-000000000011/availability?from=2027-03-01&to=2027-03-07"
```

```bash
curl http://localhost:3000/appointments \
  -H 'content-type: application/json' \
  -d '{
    "professionalId": "00000000-0000-4000-8000-000000000011",
    "patientName": "Maria Souza",
    "patientPhone": "+5511999990000",
    "start": "2027-03-01T09:00:00-03:00"
  }'
```

Repetir o segundo pedido devolve `409` com o motivo:

```json
{
  "error": {
    "code": "slot_unavailable",
    "message": "horário já ocupado",
    "reasons": [{ "code": "already_booked", "message": "horário já ocupado" }]
  }
}
```

O encaixe recebe o mesmo corpo, mais `reason` e `authorizedBy`.

## Organização

```
src/domain/       regras de negócio: funções puras, sem banco, HTTP ou relógio
src/scheduling.ts casos de uso: carrega a agenda, aplica as regras e grava
src/app.ts        HTTP: validação, rotas e OpenAPI
src/db/           schema, conexão, migrations e seed
src/queue/        lembretes
```

A listagem e a marcação usam a mesma função de regras (`violationsOf`, em
`src/domain/availability.ts`). Por isso, um horário listado como livre só é recusado se algo
mudar entre a consulta e a marcação.

O instante atual entra como parâmetro nas regras, então os testes não dependem do relógio real.

## Marcação dupla

São duas camadas, porque cada uma resolve um problema diferente.

**1. Lock no profissional.** A marcação roda em uma transação que começa com
`SELECT … FOR NO KEY UPDATE` na linha do profissional. Dois pedidos para o mesmo profissional
entram em fila, e o segundo só checa as regras depois que o primeiro terminou. Assim ele recebe
o motivo correto. Profissionais diferentes não esperam um pelo outro.

**2. Constraint no banco.** Uma `EXCLUDE USING gist` recusa duas consultas ativas com períodos
sobrepostos para o mesmo profissional. Ela vale até para quem gravar sem passar pela API.
Um `UNIQUE` no início não bastaria: 09:00–09:30 e 09:15–09:45 começam em horários diferentes,
mas se sobrepõem.

Por que não só a constraint: ela ignora encaixes de propósito, então é o lock que impede uma
marcação normal de cair em cima de um encaixe simultâneo.

Por que não uma transação serializável: também funcionaria, mas exigiria repetir a transação a
cada conflito. O lock é mais simples, e a disputa se limita a um profissional.

Os testes disparam 2 e 20 pedidos simultâneos, gravam direto no banco sem o lock e fazem encaixe e
marcação normal concorrerem pelo mesmo horário.

## Datas e fuso horário

- O banco guarda instantes (`timestamptz`). Expediente e bloqueios ficam em hora local, porque
  "abre às 08:00" continua valendo quando o relógio muda.
- A conversão usa `Temporal` e o fuso da clínica, nunca o do servidor.
- O `start` de uma marcação precisa ter offset (`-03:00` ou `Z`). Sem ele, o pedido é recusado.
- Quando o relógio adianta, a hora que não existe nunca é oferecida.
- Quando o relógio atrasa, a hora repetida gera dois horários distintos, e um bloqueio nela cobre
  as duas ocorrências.

Os testes cobrem `America/Manaus`, `America/New_York` e `America/Santiago`, onde a mudança acontece
à meia-noite e o dia começa à 01:00.

## Decisões onde o enunciado deixava em aberto

- **Horizonte:** conta dias de calendário no fuso da clínica, e o último dia vale inteiro.
- **Antecedência:** exatamente no limite é permitido.
- **Horários oferecidos:** partem do início de cada turno, de duração em duração. Serviços mais
  longos que a consulta padrão usam o passo da consulta padrão, para oferecer mais opções.
- **Marcação fora dessa grade:** é aceita se cumprir as regras (ex.: 09:10).
- **Motivos:** a recusa traz todos de uma vez, não só o primeiro.
- **Cancelamento:** mantém o registro com status `cancelled`. Cancelar de novo é inofensivo.
- **Encaixe:** tem rota própria, para ninguém furar uma regra sem querer. Guarda motivo,
  responsável e quais regras foram ignoradas, e ocupa o horário para as marcações normais.
- **Redis fora do ar:** a consulta é marcada mesmo assim. O lembrete se perde e a falha vai para o log.

## Testes

```bash
bun test
```

Os de integração precisam dos containers no ar. Eles criam e limpam um banco próprio,
`agenda_test`, sem tocar no banco de desenvolvimento.

Só as regras, sem Docker:

```bash
bun run test:unit
```

## Limitações

- Não há autenticação. Em produção, o encaixe exigiria um usuário da clínica, e o `authorizedBy`
  viria da sessão, não do corpo do pedido.
- Clínicas, profissionais e bloqueios só são cadastrados pelo seed.
- A disponibilidade aceita períodos de até 62 dias por consulta.
