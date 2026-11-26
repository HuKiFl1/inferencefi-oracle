// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {MockRateOracle} from "../src/MockRateOracle.sol";
import {MockRateOracleBinding} from "./MockRateOracle.t.sol";

/// Treats "exactly maxAge old" as stale: off by one against the vectors.
contract StaleInclusiveOracle is MockRateOracle {
    constructor(address k, uint256[] memory f, uint256[] memory c, uint256 s, uint256 g, uint256 a)
        MockRateOracle(k, f, c, s, g, a)
    {}

    function checkFresh() public view override {
        if (!hasRate) revert NoRate();
        if (block.timestamp - lastUpdate >= maxAge) revert Stale();
    }
}

/// The replay must fail against oracles that differ from the vectors' policy.
/// Each case runs the replay in an external self-call and requires it to revert.
contract NegativeControlsTest is MockRateOracleBinding {
    enum Mutation {
        None,
        StaleInclusive,
        LooserStep,
        NoMinGap
    }

    Mutation internal mutation;

    function _deploy(Policy memory p, address keeper) internal override returns (address) {
        if (mutation == Mutation.StaleInclusive) {
            return address(new StaleInclusiveOracle(keeper, p.floor, p.ceiling, p.maxStepBps, p.minGap, p.maxAge));
        }
        uint256 step = mutation == Mutation.LooserStep ? p.maxStepBps + 1 : p.maxStepBps;
        uint256 gap = mutation == Mutation.NoMinGap ? 0 : p.minGap;
        return address(new MockRateOracle(keeper, p.floor, p.ceiling, step, gap, p.maxAge));
    }

    function replayMutated(Mutation m, string memory suite) external {
        mutation = m;
        _replaySuite(suite);
    }

    function _mustFail(Mutation m, string memory suite) internal {
        try this.replayMutated(m, suite) {
            revert(string.concat("replay accepted a divergent oracle on ", suite));
        } catch {}
    }

    function test_rejectsStaleOffByOne() public {
        _mustFail(Mutation.StaleInclusive, "boundaries-2coin");
    }

    function test_rejectsLooserStep() public {
        _mustFail(Mutation.LooserStep, "boundaries-2coin");
    }

    function test_rejectsMissingMinGap() public {
        _mustFail(Mutation.NoMinGap, "feed-2coin");
    }

    function test_controlStillPasses() public {
        this.replayMutated(Mutation.None, "boundaries-2coin");
    }
}
