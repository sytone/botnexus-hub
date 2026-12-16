using System.Text;
using BotNexus.Domain.Primitives;
using BotNexus.Domain.World;
using BotNexus.Extensions.HubConnector;
using BotNexus.Gateway.Abstractions.Conversations;
using BotNexus.Gateway.Abstractions.Models;
using BotNexus.Gateway.Dispatching;
namespace Connector.Tests;
internal static class SummaryTests
{
    public static IEnumerable<(string Name, Func<Task> Run)> All()
    {
        yield return ("saved conversation purpose is optional bounded metadata, never history", SavedPurpose);
    }
    private static async Task SavedPurpose()
    {
        foreach (var value in new string?[] { null, "   ", "  A saved description  ", "<img src=x onerror=alert(1)>", new string('s', 1200) })
        {
            var (store, fake) = StoreProxy.New();
            var row = ConversationFactory.CreateForChannel(ConversationId.From("c_summary"), AgentId.From("helper"), "Summary test", CitizenId.Of(UserId.From("synthetic-user")));
            row.Purpose = value;
            row.Instructions = "PRIVATE_INSTRUCTIONS_NOT_A_SUMMARY";
            fake.Rows[row.ConversationId.Value] = row;
            fake.Summaries.Add(new ConversationSummary(row.ConversationId.Value, row.AgentId.Value, row.Title, false, row.Status.ToString(), null, 0, row.CreatedAt, row.UpdatedAt, "DO_NOT_USE_STALE_SUMMARY", row.Kind.ToString(), row.Source.ToString(), row.Visibility.ToString()));
            var values = new Dictionary<string, string?> { ["HUB_URL"] = "https://hub.example", ["HUB_WORLD_ID"] = "summary-test", ["HUB_WORLD_NAME"] = "Synthetic", ["HUB_WORLD_BASE_URL"] = "https://world.example", ["HUB_WORLD_TOKEN"] = "synthetic-token", ["HUB_ALLOWED_AGENTS"] = "helper" };
            var options = HubConnectorConfigurationReader.Load(k => values.GetValueOrDefault(k)).Options ?? throw new Exception("invalid fixture");
            var agent = new AgentDescriptor { AgentId = AgentId.From("helper"), DisplayName = "Helper", ModelId = "synthetic", ApiProvider = "synthetic" };
            var snapshot = await new HubSnapshotBuilder(options, store, new FakeAgents(agent), new FakeWorld()).BuildAsync();
            var expected = string.IsNullOrWhiteSpace(value) ? null : value.Trim()[..Math.Min(value.Trim().Length, 1024)];
            if (snapshot.Conversations.Single().Summary != expected) throw new Exception("saved purpose projection mismatch");
            var json = Encoding.UTF8.GetString(HubProtocol.EncodeSnapshot(snapshot));
            if (json.Contains("PRIVATE_INSTRUCTIONS_NOT_A_SUMMARY") || json.Contains("DO_NOT_USE_STALE_SUMMARY") || fake.Calls.Contains("ListAsync")) throw new Exception("private history or stale metadata exported");
            if (expected is null && json.Contains("\"summary\"")) throw new Exception("absent purpose should omit the optional field");
        }
    }
}
